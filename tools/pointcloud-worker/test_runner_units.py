# SPDX-License-Identifier: AGPL-3.0-or-later
"""Unit checks for runner.py's pure helpers (cancel predicate and
the streaming contours transform). Plain-assert style so it runs
anywhere with `python3 test_runner_units.py` and needs no test
framework; `python3 -m pytest test_runner_units.py` also works.

boto3/psycopg2 are stubbed before import because these tests only
exercise pure functions, and requiring the worker's conda image
just to import the module would keep this from running in CI or on
a dev laptop.
"""

import json
import sys
import tempfile
import types
from pathlib import Path

for name in ("boto3", "psycopg2", "psycopg2.extras"):
    if name not in sys.modules:
        sys.modules[name] = types.ModuleType(name)
sys.modules["psycopg2"].extras = sys.modules["psycopg2.extras"]

sys.path.insert(0, str(Path(__file__).parent))
import runner  # noqa: E402


def test_is_cancel_requested():
    assert runner.is_cancel_requested("cancel_requested") is True
    for other in ("queued", "running", "cancelled", "failed", "done", None, 7):
        assert runner.is_cancel_requested(other) is False


def test_add_feet_field():
    f = {"type": "Feature", "properties": {"elevation_m": 100}}
    runner.add_feet_field(f)
    assert f["properties"]["elevation_ft"] == 328.1
    # Missing properties object: created, no feet added, no crash.
    bare = {"type": "Feature"}
    runner.add_feet_field(bare)
    assert bare["properties"] == {}
    # Null / boolean elevations (nodata edges) never produce feet.
    weird = {"type": "Feature", "properties": {"elevation_m": None}}
    runner.add_feet_field(weird)
    assert "elevation_ft" not in weird["properties"]
    boolish = {"type": "Feature", "properties": {"elevation_m": True}}
    runner.add_feet_field(boolish)
    assert "elevation_ft" not in boolish["properties"]


def _feature(ele):
    return {
        "type": "Feature",
        "properties": {"elevation_m": ele},
        "geometry": {"type": "LineString", "coordinates": [[0, 0], [1, 1]]},
    }


def test_stream_contours_with_feet():
    with tempfile.TemporaryDirectory() as td:
        seq = Path(td) / "in.geojsonl"
        out = Path(td) / "out.geojson"
        lines = [json.dumps(_feature(e)) for e in (10, 20.5, 30)]
        # Second line carries the RFC 8142 RS prefix and there is a
        # blank line: both must be tolerated.
        lines[1] = "\x1e" + lines[1]
        seq.write_text("\n".join([lines[0], "", lines[1], lines[2]]) + "\n")

        count = runner.stream_contours_with_feet(seq, out)
        assert count == 3

        doc = json.loads(out.read_text())
        assert doc["type"] == "FeatureCollection"
        assert len(doc["features"]) == 3
        feet = [f["properties"]["elevation_ft"] for f in doc["features"]]
        assert feet == [32.8, 67.3, 98.4]
        # Geometry must round-trip untouched.
        assert doc["features"][0]["geometry"]["coordinates"] == [[0, 0], [1, 1]]


def test_stream_contours_empty_input():
    with tempfile.TemporaryDirectory() as td:
        seq = Path(td) / "in.geojsonl"
        out = Path(td) / "out.geojson"
        seq.write_text("")
        assert runner.stream_contours_with_feet(seq, out) == 0
        # Even an empty result is a valid (empty) FeatureCollection.
        doc = json.loads(out.read_text())
        assert doc == {"type": "FeatureCollection", "features": []}


def test_reclaim_abandoned_scratch():
    """#206: a dir whose job is dead goes, an alive job's dir and a
    dir the worker does not recognize both stay."""
    # The except in the function needs a real exception type on the
    # psycopg2 stub.
    sys.modules["psycopg2"].Error = RuntimeError

    class Cur:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def execute(self, _q, params):
            self.last = params[0]

        def fetchone(self):
            return (1,) if self.last == "alive" else None

    class Conn:
        def cursor(self):
            return Cur()

        def commit(self):
            pass

        def rollback(self):
            pass

    with tempfile.TemporaryDirectory() as td:
        scratch = Path(td)
        old = runner.SCRATCH
        runner.SCRATCH = scratch
        try:
            (scratch / "job-alive").mkdir()
            (scratch / "job-dead").mkdir()
            (scratch / "copc-dead2").mkdir()
            (scratch / "mosaic-dead3").mkdir()
            (scratch / "colorize-dead4").mkdir()
            (scratch / "unrelated").mkdir()
            removed = runner.reclaim_abandoned_scratch(Conn())
            left = sorted(p.name for p in scratch.iterdir())
            assert removed == 4, removed
            assert left == ["job-alive", "unrelated"], left
        finally:
            runner.SCRATCH = old


def test_plan_grid_chunks_single_when_under_budget():
    """A small extent returns one un-buffered chunk, i.e. exactly
    the pre-#208 behavior."""
    chunks = runner.plan_grid_chunks(0, 0, 100, 100, 1.0, 64_000_000, 8)
    assert len(chunks) == 1, chunks
    assert chunks[0]["core"] == chunks[0]["buffered"] == (0, 0, 100, 100)


def test_plan_grid_chunks_tiles_exactly():
    """#208: cores tile the extent with no gaps, no overlaps, all
    edges on the resolution lattice, and every buffered tile inside
    the cell budget."""
    minx, miny, maxx, maxy = 100.0, 200.0, 100.0 + 3000, 200.0 + 2500
    res = 1.0
    budget = 1_000_000  # forces chunking: 3000x2500 = 7.5M cells
    buffer_cells = 8
    chunks = runner.plan_grid_chunks(
        minx, miny, maxx, maxy, res, budget, buffer_cells
    )
    assert len(chunks) > 1
    area = 0.0
    for ch in chunks:
        cx0, cy0, cx1, cy1 = ch["core"]
        bx0, by0, bx1, by1 = ch["buffered"]
        # Alignment: core edges sit on the lattice anchored at
        # (minx, miny), so chunk rasters share one global grid.
        assert abs(((cx0 - minx) / res) - round((cx0 - minx) / res)) < 1e-9
        assert abs(((cy0 - miny) / res) - round((cy0 - miny) / res)) < 1e-9
        # Buffer contains the core and stays inside the extent.
        assert bx0 <= cx0 and by0 <= cy0 and bx1 >= cx1 and by1 >= cy1
        assert bx0 >= minx and by0 >= miny and bx1 <= maxx and by1 <= maxy
        # Buffered tile respects the cell budget.
        cells = ((bx1 - bx0) / res) * ((by1 - by0) / res)
        assert cells <= budget, cells
        area += (cx1 - cx0) * (cy1 - cy0)
    # Cores cover the extent exactly (area equality + pairwise
    # disjointness follows from the regular grid construction).
    assert abs(area - (maxx - minx) * (maxy - miny)) < 1e-6, area
    # No two cores overlap.
    cores = [c["core"] for c in chunks]
    for i in range(len(cores)):
        for j in range(i + 1, len(cores)):
            a, b = cores[i], cores[j]
            assert not (
                a[0] < b[2] and a[2] > b[0] and a[1] < b[3] and a[3] > b[1]
            ), (a, b)


def test_plan_grid_chunks_elkins_shape():
    """The motivating case: ~30.7km x 13.5km at 1m is ~414M cells,
    2.9x over the old cap; it must plan to a sane chunk count with
    full coverage."""
    chunks = runner.plan_grid_chunks(
        0, 0, 30_700, 13_500, 1.0, 64_000_000, 8
    )
    assert 1 < len(chunks) <= 24, len(chunks)
    area = sum(
        (c["core"][2] - c["core"][0]) * (c["core"][3] - c["core"][1])
        for c in chunks
    )
    assert abs(area - 30_700 * 13_500) < 1e-3


def test_pdal_bounds_str():
    """Takes a (minx, miny, maxx, maxy) BOX and interleaves it into
    PDAL's ([xmin, xmax], [ymin, ymax]) shape; the box-not-args
    signature exists because an arg swap here cost a prod run."""
    assert runner.pdal_bounds_str((1, 2, 3, 4)) == "([1, 3], [2, 4])"
    chunk = runner.plan_grid_chunks(0, 0, 100, 100, 1.0, 64_000_000, 8)[0]
    assert runner.pdal_bounds_str(chunk["buffered"]) == (
        "([0, 100], [0, 100])"
    )


def test_compute_zonal_stats_arrays():
    values = [1.0, 2.0, 3.0, float("nan"), 10.0, 20.0]
    fids = [1, 1, 1, 1, 2, 0]
    out = runner.compute_zonal_stats_arrays(
        values, fids, ["mean", "min", "max", "sum", "count"]
    )
    assert out[1]["count"] == 3
    assert out[1]["mean"] == 2.0
    assert out[1]["min"] == 1.0
    assert out[1]["max"] == 3.0
    assert out[1]["sum"] == 6.0
    assert out[2]["count"] == 1
    assert out[2]["mean"] == 10.0
    assert 0 not in out


def test_finish_job_keeps_the_lease():
    class Cursor:
        def __init__(self):
            self.sql = ""
            self.args = None

        def execute(self, sql, args):
            self.sql = sql
            self.args = args
            self.rowcount = 1

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

    class Conn:
        def __init__(self):
            self.cur = Cursor()
            self.commits = 0

        def cursor(self):
            return self.cur

        def commit(self):
            self.commits += 1

    conn = Conn()
    token = "11111111-1111-1111-1111-111111111111"
    assert runner.finish_job(conn, "job-1", None, token) is True
    assert "state IN ('running', 'cancel_requested')" in conn.cur.sql
    assert "claim_token = %s::uuid" in conn.cur.sql
    assert "IS NULL" not in conn.cur.sql
    assert conn.cur.args == ("job-1", token)
    assert conn.commits == 1
    refused = Conn()
    assert runner.finish_job(refused, "job-2", "boom", None) is False
    assert refused.cur.args is None
    runner.remember_lease("job-3", token)
    beat = Conn()
    try:
        runner.set_progress(beat, "job-3", 10)
    except Exception:
        pass
    assert "claim_token = %s::uuid" in beat.cur.sql


def test_merge_item_data_checks_the_lease_in_the_write():
    class Cursor:
        def __init__(self):
            self.sql = ""
            self.rowcount = 0

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def execute(self, sql, _args=None):
            self.sql += "\n" + sql
            if "UPDATE item" in sql:
                self.rowcount = 0

    class Conn:
        def __init__(self):
            self.cur = Cursor()
            self.commits = 0
            self.rolled = 0

        def cursor(self):
            return self.cur

        def commit(self):
            self.commits += 1

        def rollback(self):
            self.rolled += 1

    token = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    runner.remember_lease("job-pub", token)
    runner._current_job_id = "job-pub"
    conn = Conn()
    try:
        raised = False
        try:
            runner.merge_item_data(conn, "item-1", {"processingState": "ready"})
        except runner.JobLost:
            raised = True
        assert raised
        assert "FOR UPDATE" in conn.cur.sql
        assert "UPDATE item" in conn.cur.sql
        assert "EXISTS (SELECT 1 FROM held)" in conn.cur.sql
        assert conn.rolled == 1
        assert conn.commits == 0
    finally:
        runner._current_job_id = None


class _JobDb:
    """Just enough of analysis_job + item for the settle order: the
    item merge only lands while the job is still live, as in SQL."""

    def __init__(self):
        self.state = "running"
        self.item_patches = []
        self.commits = 0
        self.rolled = 0

    def cursor(self):
        db = self

        class Cursor:
            rowcount = 0

            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

            def execute(self, sql, args=None):
                self.rowcount = 0
                if "UPDATE item" in sql:
                    if db.state in ("running", "cancel_requested"):
                        db.item_patches.append(json.loads(args[2]))
                        self.rowcount = 1
                elif "UPDATE analysis_job" in sql and db.state in (
                    "running",
                    "cancel_requested",
                ):
                    if "'cancelled'" in sql:
                        db.state = "cancelled"
                    elif "'failed'" in sql:
                        db.state = "failed"
                    self.rowcount = 1

        return Cursor()

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rolled += 1


def _settle_with(fn, *args):
    token = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    job = {
        "id": "job-husk",
        "kind": "hillshade",
        "target_item_id": "item-husk",
        "claim_token": token,
    }
    runner.remember_lease("job-husk", token)
    runner._current_job_id = "job-husk"
    db = _JobDb()
    try:
        fn(db, job, *args)
    finally:
        runner._current_job_id = None
    return db


def test_failed_job_stamps_its_husk_item():
    db = _settle_with(runner.settle_failed, "bad input")
    assert db.state == "failed"
    assert db.item_patches == [
        {"processingState": "failed", "processingError": "bad input"}
    ]


def test_cancelled_job_stamps_its_husk_item():
    db = _settle_with(runner.settle_cancelled)
    assert db.state == "cancelled"
    assert len(db.item_patches) == 1
    assert db.item_patches[0]["processingState"] == "failed"
    assert "cancelled" in db.item_patches[0]["processingError"]


ORG_A = "0a1b2c3d-0000-4000-8000-000000000001"
ORG_B = "0a1b2c3d-0000-4000-8000-000000000002"


def test_source_keys_are_pinned_to_the_layer_prefix():
    tl = runner.TILE_LAYER_KIND
    assert (
        runner.pinned_source_key({"cogStorageKey": tl + "/a/cog.tif"}, tl, "cogStorageKey", org_id=ORG_A)
        == tl + "/a/cog.tif"
    )
    # Falls through to the next field when the first is empty.
    assert (
        runner.pinned_source_key(
            {"cogStorageKey": "", "storageKey": tl + "/b.tif"},
            tl,
            "cogStorageKey",
            "storageKey",
            org_id=ORG_A,
        )
        == tl + "/b.tif"
    )
    assert runner.pinned_source_key({}, tl, "cogStorageKey", org_id=ORG_A) is None
    for bad in (
        "feedback-screenshot/x.png",
        "item-point-cloud/y.copc.laz",
        tl + "/../feedback-screenshot/x.png",
        tl + "/",
        tl,
        tl + "%2Fx",
    ):
        raised = False
        try:
            runner.pinned_source_key({"cogStorageKey": bad}, tl, "cogStorageKey", org_id=ORG_A)
        except RuntimeError:
            raised = True
        assert raised, bad


def test_source_key_in_org_layout_must_name_the_source_item_org():
    tl = runner.TILE_LAYER_KIND
    own = runner.storage_key(tl, ORG_A)
    other = runner.storage_key(tl, ORG_B)
    assert runner.pinned_source_key({"cogStorageKey": own}, tl, "cogStorageKey", org_id=ORG_A) == own
    for org in (ORG_B, None, ""):
        try:
            runner.pinned_source_key({"cogStorageKey": own}, tl, "cogStorageKey", org_id=org)
        except RuntimeError:
            continue
        raise AssertionError(f"accepted a key of org A for org {org!r}")
    try:
        runner.pinned_source_key({"cogStorageKey": other}, tl, "cogStorageKey", org_id=ORG_A)
    except RuntimeError:
        pass
    else:
        raise AssertionError("accepted another org's key")
    # Older keys name no org and keep their earlier behaviour.
    older = tl + "/5f0e2d1c-1111-4222-8333-444455556666"
    assert runner.pinned_source_key({"storageKey": older}, tl, "storageKey", org_id=ORG_B) == older


def test_job_keys_in_org_layout_must_name_the_job_org():
    pc = runner.POINT_CLOUD_KIND
    own = runner.storage_key(pc, ORG_A)
    assert runner.require_job_key(own, ORG_A, pc, "A source tile") == own
    older = "item-point-cloud/5f0e2d1c-1111-4222-8333-444455556666"
    assert runner.require_job_key(older, ORG_B, pc, "A source tile") == older
    try:
        runner.require_job_key(own, ORG_B, pc, "A source tile")
    except RuntimeError as err:
        assert "A source tile" in str(err)
    else:
        raise AssertionError("accepted another org's source tile")


def test_job_keys_must_parse_and_be_of_the_expected_kind():
    pc = runner.POINT_CLOUD_KIND
    own_file = runner.storage_key("item-file", ORG_A)
    older_file = "item-file/5f0e2d1c-1111-4222-8333-444455556666"
    for bad in (
        own_file,
        older_file,
        "",
        None,
        "not-a-kind/5f0e2d1c-1111-4222-8333-444455556666",
        "item-point-cloud/../item-file/x",
        "item-point-cloud//x",
        "item-point-cloud",
        "item-point-cloud/o/NOT-AN-ORG/x",
        "item-point-cloud/%2e%2e/x",
    ):
        try:
            runner.require_job_key(bad, ORG_A, pc, "A source tile")
        except RuntimeError:
            continue
        raise AssertionError(f"accepted {bad!r} as a point cloud source")
    # Older keys of the right kind keep working for any org.
    assert runner.require_job_key(older_file, ORG_B, "item-file", "The zone features") == older_file
    assert runner.require_job_key(own_file, ORG_A, "item-file", "The zone features") == own_file


def test_parser_matches_the_shared_cases():
    cases_path = (
        Path(__file__).parent.parent.parent
        / "apps"
        / "portal-api"
        / "src"
        / "storage"
        / "object-key-cases.json"
    )
    cases = json.loads(cases_path.read_text())["cases"]
    assert len(cases) > 20
    for case in cases:
        got = runner.parse_object_key(case["key"])
        want = tuple(case["parsed"]) if case["parsed"] is not None else None
        assert got == want, (case["key"], got, want)


def test_suffixes_are_limited_per_kind():
    assert runner.storage_key("map-icon", ORG_A, ".png").endswith(".png")
    assert runner.storage_key("analysis-artifact", ORG_A, ".geojson").endswith(".geojson")
    for kind, suffix in (("item-file", ".png"), ("item-tile-layer", ".geojson"), ("map-icon", ".geojson")):
        try:
            runner.storage_key(kind, ORG_A, suffix)
        except RuntimeError:
            continue
        raise AssertionError(f"{kind} took {suffix}")
    try:
        runner.storage_key("not-a-kind", ORG_A)
    except RuntimeError:
        pass
    else:
        raise AssertionError("accepted an unknown kind")


def test_embedding_cap_removes_least_recently_used_cells():
    item = "5f0e2d1c-1111-4222-8333-444455556666"
    other_item = "5f0e2d1c-1111-4222-8333-444455556667"

    def cell(i, org=ORG_A):
        return f"sam-embed/o/{org}/{item}/16/{i}/0"

    rows = []
    for i in range(5):
        rows.append((cell(i) + ".bin", ORG_A, 100 + i))
        rows.append((cell(i) + ".json", ORG_A, 100 + i))
    # Cell 0 was read recently, so cell 1 is now the oldest.
    rows.append((cell(0) + ".bin", ORG_A, 500))
    # An older-layout cell with no read time goes first.
    rows.append((f"sam-embed/{item}/16/9/9.bin", ORG_A, None))
    # Rows that are not this item's embeddings are never touched.
    rows.append((f"sam-embed/o/{ORG_A}/{other_item}/16/0/0.bin", ORG_A, 1))
    rows.append((f"item-file/o/{ORG_A}/{item}", ORG_A, 1))
    out = runner.sam_embed_evictions(rows, item, cap=3, keep_base=cell(4))
    keys = sorted(k for k, _ in out)
    assert keys == sorted(
        [f"sam-embed/{item}/16/9/9.bin", cell(1) + ".bin", cell(1) + ".json", cell(2) + ".bin", cell(2) + ".json"]
    ), keys
    # 6 cells, cap 3: three whole cells go; the kept cell never does.
    assert len({runner.sam_embed_cell(k, item) for k, _ in out}) == 3
    assert all(runner.sam_embed_cell(k, item) != cell(4) for k, _ in out)
    assert runner.sam_embed_evictions(rows, item, cap=10) == []


class _EvictConn:
    def __init__(self, rows):
        self.rows = rows
        self.executed = []

    def cursor(self):
        conn = self

        class Cursor:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def execute(self, sql, params=None):
                conn.executed.append((sql, params))
                self._last = sql

            def fetchall(self):
                return conn.rows

            def fetchone(self):
                return (4,)

        return Cursor()

    def commit(self):
        pass

    def rollback(self):
        pass


class _S3:
    def __init__(self):
        self.deleted = []

    def delete_object(self, Bucket, Key):
        self.deleted.append(Key)


def test_embedding_cap_deletes_objects_and_ledger_rows():
    item = "5f0e2d1c-1111-4222-8333-444455556666"
    rows = [(f"sam-embed/o/{ORG_A}/{item}/16/{i}/0.bin", ORG_A, i) for i in range(3)]
    conn = _EvictConn(rows)
    s3 = _S3()
    saved = runner.SAM_EMBED_MAX_CELLS_PER_ITEM
    runner.SAM_EMBED_MAX_CELLS_PER_ITEM = 2
    try:
        removed = runner.evict_sam_embeddings(conn, s3, item, ORG_A, keep_base=None)
    finally:
        runner.SAM_EMBED_MAX_CELLS_PER_ITEM = saved
    assert removed == 1
    assert s3.deleted == [f"sam-embed/o/{ORG_A}/{item}/16/0/0.bin"]
    # The listing is limited to the imagery item's org.
    select_sql, select_params = conn.executed[0]
    assert "org_id = %s::uuid AND item_id = %s::uuid" in select_sql, select_sql
    assert select_params == (ORG_A, item)
    # The ledger row of the removed object is marked deleted.
    assert any("UPDATE storage_object SET deleted_at" in sql for sql, _ in conn.executed)


class _LedgerConn:
    """Connection double for ledger_record: answers each fetchone from
    a script and records every statement."""

    def __init__(self, answers):
        self.answers = list(answers)
        self.executed = []
        self.commits = 0

    def cursor(self):
        conn = self

        class Cursor:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def execute(self, sql, params=None):
                conn.executed.append((sql, params))

            def fetchone(self):
                return conn.answers.pop(0)

        return Cursor()

    def commit(self):
        self.commits += 1

    def rollback(self):
        pass

    def totals(self):
        return [p for sql, p in self.executed if sql.startswith("INSERT INTO org_storage_usage")]


def test_ledger_record_counts_new_rewritten_and_revived_keys():
    key = f"sam-embed/o/{ORG_A}/5f0e2d1c-1111-4222-8333-444455556666/16/1/2.bin"
    # A new key: inserted and counted once.
    conn = _LedgerConn([(100,)])
    runner.ledger_record(conn, key, ORG_A, "sam-embed", 100)
    assert conn.totals() == [(ORG_A, 100, 1)]
    # A key marked deleted by the cache cap and written again: the row
    # comes back and its bytes and object count are added again.
    conn = _LedgerConn([None, (100, True)])
    runner.ledger_record(conn, key, ORG_A, "sam-embed", 120)
    update_sql, update_params = conn.executed[2]
    assert "deleted_at = NULL" in update_sql and "org_id = %s::uuid" in update_sql
    assert update_params == (120, None, key, ORG_A)
    assert conn.totals() == [(ORG_A, 120, 1)]
    # A live key written again: only the size difference is added.
    conn = _LedgerConn([None, (100, False)])
    runner.ledger_record(conn, key, ORG_A, "sam-embed", 130)
    assert conn.totals() == [(ORG_A, 30, 0)]
    # Same size again: totals untouched.
    conn = _LedgerConn([None, (130, False)])
    runner.ledger_record(conn, key, ORG_A, "sam-embed", 130)
    assert conn.totals() == []
    # A row of another org is left alone and nothing is counted.
    conn = _LedgerConn([None, None])
    runner.ledger_record(conn, key, ORG_B, "sam-embed", 130)
    assert conn.totals() == []
    assert conn.commits == 1


class _ReadConn:
    """Connection double for a single read: counts commits."""

    def __init__(self, row):
        self.row = row
        self.commits = 0

    def cursor(self):
        conn = self

        class Cursor:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def execute(self, sql, params=None):
                pass

            def fetchone(self):
                return conn.row

        return Cursor()

    def commit(self):
        self.commits += 1


def test_reads_do_not_leave_a_transaction_open():
    conn = _ReadConn(({"storageKey": "k"},))
    assert runner.item_data(conn, "item") == {"storageKey": "k"}
    assert conn.commits == 1
    conn = _ReadConn((1,))
    assert runner.owns_job(conn, "job", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa") is True
    assert conn.commits == 1


def test_mercator_ground_scale():
    import math
    # At 39 N one ground meter is about 1.287 mercator units.
    assert abs(runner.mercator_units_per_meter(39) - 1 / math.cos(math.radians(39))) < 1e-12
    y = 6378137.0 * math.log(math.tan(math.pi / 4 + math.radians(39) / 2))
    assert abs(runner.mercator_y_to_lat(y) - 39) < 1e-9
    assert runner.mercator_units_per_meter(0) == 1.0


def test_zonal_cell_cap():
    assert runner.zonal_too_large(10000, 10000) is True
    assert runner.zonal_too_large(4000, 4000) is False


def test_plan_grid_chunks_refuses_before_building():
    try:
        runner.plan_grid_chunks(0, 0, 1e7, 1e7, 0.25, 4_000_000, 16)
    except RuntimeError as err:
        assert "gridding passes" in str(err)
    else:
        raise AssertionError("expected a refusal")


def test_tool_beat_stops_on_lost_lease_and_closed_connection():
    sys.modules["psycopg2"].Error = RuntimeError

    class C:
        closed = 0
        rolled = 0

        def rollback(self):
            self.rolled += 1

    orig = runner.set_progress
    try:
        runner.set_progress = lambda *a: (_ for _ in ()).throw(runner.JobLost())
        try:
            runner.tool_beat(C(), "j", None)
        except runner.JobLost:
            pass
        else:
            raise AssertionError("JobLost must stop the tool")

        runner.set_progress = lambda *a: (_ for _ in ()).throw(ValueError("blip"))
        c = C()
        runner.tool_beat(c, "j", None)  # a blip on a live connection is survived
        assert c.rolled == 1
        c.closed = 1
        try:
            runner.tool_beat(c, "j", None)
        except RuntimeError as err:
            assert "database connection" in str(err)
        else:
            raise AssertionError("a closed connection must stop the tool")
    finally:
        runner.set_progress = orig


def test_failure_stamp_keeps_a_handler_message():
    calls = []

    class C:
        def rollback(self):
            pass

    orig_get, orig_merge = runner.item_data, runner.merge_item_data
    try:
        runner.merge_item_data = lambda conn, item, patch: calls.append(patch)
        runner.item_data = lambda conn, item: {
            "processingState": "failed",
            "processingError": "This cloud has no color to borrow.",
        }
        runner.stamp_target_failed(C(), {"kind": "hillshade", "target_item_id": "t"}, "raw gdal error")
        assert calls == [], calls
        runner.item_data = lambda conn, item: {"processingState": "running"}
        runner.stamp_target_failed(C(), {"kind": "hillshade", "target_item_id": "t"}, "raw gdal error")
        assert calls and calls[0]["processingError"] == "raw gdal error"
    finally:
        runner.item_data, runner.merge_item_data = orig_get, orig_merge


def test_failed_vector_job_stamps_its_data_layer():
    # contours and zonal-stats pre-create a data_layer; a failure must
    # leave a reason on it instead of a silent empty layer.
    calls = []

    class C:
        def rollback(self):
            pass

    orig_get, orig_merge = runner.item_data, runner.merge_item_data
    try:
        runner.merge_item_data = lambda conn, item, patch: calls.append((item, patch))
        runner.item_data = lambda conn, item: {}
        for kind in ("contours", "zonal-stats"):
            runner.stamp_target_failed(C(), {"kind": kind, "target_item_id": "dl"}, "No contour lines came out.")
        assert [c[0] for c in calls] == ["dl", "dl"]
        assert calls[0][1]["processingState"] == "failed"
        assert calls[0][1]["processingError"].startswith("No contour lines")
        # A kind with no target of its own is still left alone.
        calls.clear()
        runner.stamp_target_failed(C(), {"kind": "sam-embed", "target_item_id": "x"}, "boom")
        assert calls == []
    finally:
        runner.item_data, runner.merge_item_data = orig_get, orig_merge


def test_non_metric_crs_is_refused():
    utm = (
        'PROJCS["WGS 84 / UTM zone 11N",GEOGCS["WGS 84",DATUM["WGS_1984",'
        'SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],'
        'UNIT["degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],'
        'PARAMETER["scale_factor",0.9996],UNIT["metre",1]]'
    )
    assert runner.non_metric_crs_reason(utm) is None
    assert runner.non_metric_crs_reason("") is None
    ftus = utm.replace('UNIT["metre",1]', 'UNIT["US survey foot",0.304800609601219]')
    assert "US survey foot" in runner.non_metric_crs_reason(ftus)
    vert_ft = (
        'COMPD_CS["x",' + utm + ',VERT_CS["NAVD88",VERT_DATUM["NAVD88",2005],'
        'UNIT["foot",0.3048]]]'
    )
    assert "foot" in runner.non_metric_crs_reason(vert_ft)
    geo = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257]],UNIT["degree",0.0174532925199433]]'
    assert "geographic" in runner.non_metric_crs_reason(geo)
    wkt2 = (
        'PROJCRS["NAD83 / California zone 6 (ftUS)",BASEGEOGCRS["NAD83",'
        'ELLIPSOID["GRS 1980",6378137,298.257222101,LENGTHUNIT["metre",1]],'
        'ANGLEUNIT["degree",0.0174532925199433]],CONVERSION["x",'
        'PARAMETER["Scale",1,SCALEUNIT["unity",1]]],'
        'CS[Cartesian,2],LENGTHUNIT["US survey foot",0.304800609601219]]'
    )
    assert "US survey foot" in runner.non_metric_crs_reason(wkt2)
    try:
        runner.metric_cloud_bounds(
            {"bounds": [0, 0, 0, 1, 1, 1], "crsWkt": ftus}, None, None, "j"
        )
    except RuntimeError as err:
        assert "meters" in str(err)
    else:
        raise AssertionError("a cloud in feet must be refused")
    assert runner.metric_cloud_bounds(
        {"bounds": [0, 0, 0, 1, 1, 1], "crsWkt": utm}, None, None, "j"
    ) == [0, 0, 0, 1, 1, 1]


def test_grid_vrt_spans_the_planned_extent():
    import tempfile as _tf
    from pathlib import Path as _P

    calls = []
    orig = (runner.run, runner.run_long, runner.plan_grid_chunks)
    chunks = [
        {"core": (0.0, 0.0, 10.0, 10.0), "buffered": (0.0, 0.0, 10.0, 10.0)},
        {"core": (10.0, 0.0, 20.0, 10.0), "buffered": (10.0, 0.0, 20.0, 10.0)},
    ]
    try:
        runner.plan_grid_chunks = lambda *a, **k: chunks
        state = {"n": 0}

        def fake_long(cmd, *a, **k):
            state["n"] += 1
            if state["n"] == 2:
                raise RuntimeError(runner._EMPTY_CHUNK_MARKERS[0])

        runner.run_long = fake_long
        runner.run = lambda cmd, *a, **k: calls.append(cmd)
        with _tf.TemporaryDirectory() as d:
            runner.grid_chunked(
                _P(d) / "c.laz", _P(d), "dtm", 1.0, [0, 0, 0, 20, 10, 5],
                True, "idw", None, "j", 0, 10,
            )
        vrt = [c for c in calls if c[0] == "gdalbuildvrt"][0]
        assert vrt[1:6] == ["-te", "0.0", "0.0", "20.0", "10.0"], vrt
    finally:
        runner.run, runner.run_long, runner.plan_grid_chunks = orig


def test_new_object_keys_carry_the_org():
    org = "0a1b2c3d-0000-4000-8000-000000000001"
    key = runner.storage_key("item-tile-layer", org)
    assert key.startswith(f"item-tile-layer/o/{org}/"), key
    assert len(key.split("/")[-1]) == 36, key
    art = runner.storage_key("analysis-artifact", org, ".geojson")
    assert art.endswith(".geojson") and art.startswith(f"analysis-artifact/o/{org}/"), art
    # The layer pin accepts the new layout for the key's own org.
    assert runner.pinned_source_key({"storageKey": key}, runner.TILE_LAYER_KIND, "storageKey", org_id=org) == key
    for bad in (None, "", "ORG", org.upper(), "../x"):
        try:
            runner.storage_key("item-tile-layer", bad)
        except RuntimeError:
            continue
        raise AssertionError(f"accepted org {bad!r}")


def test_db_connect_url_prefers_the_system_login():
    import os

    saved = {k: os.environ.get(k) for k in ("DATABASE_URL", "SYSTEM_DATABASE_URL")}
    try:
        os.environ["DATABASE_URL"] = "postgresql://app@db/x"
        os.environ.pop("SYSTEM_DATABASE_URL", None)
        assert runner.db_connect_url() == "postgresql://app@db/x"
        os.environ["SYSTEM_DATABASE_URL"] = ""
        assert runner.db_connect_url() == "postgresql://app@db/x"
        os.environ["SYSTEM_DATABASE_URL"] = "postgresql://sys@db/x"
        assert runner.db_connect_url() == "postgresql://sys@db/x"
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


if __name__ == "__main__":
    test_is_cancel_requested()
    test_db_connect_url_prefers_the_system_login()
    test_add_feet_field()
    test_stream_contours_with_feet()
    test_stream_contours_empty_input()
    test_reclaim_abandoned_scratch()
    test_plan_grid_chunks_single_when_under_budget()
    test_plan_grid_chunks_tiles_exactly()
    test_plan_grid_chunks_elkins_shape()
    test_pdal_bounds_str()
    test_compute_zonal_stats_arrays()
    test_finish_job_keeps_the_lease()
    test_merge_item_data_checks_the_lease_in_the_write()
    test_failed_job_stamps_its_husk_item()
    test_cancelled_job_stamps_its_husk_item()
    test_source_keys_are_pinned_to_the_layer_prefix()
    test_reads_do_not_leave_a_transaction_open()
    test_mercator_ground_scale()
    test_zonal_cell_cap()
    test_plan_grid_chunks_refuses_before_building()
    test_tool_beat_stops_on_lost_lease_and_closed_connection()
    test_failure_stamp_keeps_a_handler_message()
    test_non_metric_crs_is_refused()
    test_grid_vrt_spans_the_planned_extent()
    test_new_object_keys_carry_the_org()
    test_source_key_in_org_layout_must_name_the_source_item_org()
    test_job_keys_in_org_layout_must_name_the_job_org()
    test_job_keys_must_parse_and_be_of_the_expected_kind()
    test_parser_matches_the_shared_cases()
    test_suffixes_are_limited_per_kind()
    test_embedding_cap_removes_least_recently_used_cells()
    test_embedding_cap_deletes_objects_and_ledger_rows()
    test_ledger_record_counts_new_rewritten_and_revived_keys()
    print("test_runner_units: all assertions passed")



def test_tenancy_config_error(monkeypatch):
    for k in ("SYSTEM_DATABASE_URL", "CLOUD_BASE_DOMAIN", "GRATIS_TENANCY"):
        monkeypatch.delenv(k, raising=False)
    assert runner.tenancy_config_error() is None
    monkeypatch.setenv("SYSTEM_DATABASE_URL", "postgresql://system@db/x")
    assert "GRATIS_TENANCY" in runner.tenancy_config_error()
    monkeypatch.setenv("GRATIS_TENANCY", "multi")
    assert runner.tenancy_config_error() is None
    monkeypatch.setenv("SYSTEM_DATABASE_URL", "  ")
    assert "SYSTEM_DATABASE_URL" in runner.tenancy_config_error()
    monkeypatch.delenv("GRATIS_TENANCY")
    assert runner.tenancy_config_error() is None
    monkeypatch.setenv("GRATIS_TENANCY", "mutli")
    assert "must be" in runner.tenancy_config_error()
    monkeypatch.setenv("GRATIS_TENANCY", " Single ")
    assert runner.tenancy_config_error() is None


def test_no_handler_shadows_a_module_function():
    """do_hillshade and friends once assigned the source key to a local
    named storage_key, so the later storage_key(...) call raised
    "'str' object is not callable" and every derive job failed."""
    import ast

    tree = ast.parse(Path(runner.__file__).read_text())
    module_funcs = {n.name for n in tree.body if isinstance(n, ast.FunctionDef)}
    clashes = [
        (fn.name, n.id)
        for fn in ast.walk(tree)
        if isinstance(fn, ast.FunctionDef)
        for n in ast.walk(fn)
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store) and n.id in module_funcs
    ]
    assert clashes == []


def test_tile_crs_problem():
    utm = 'PROJCS["NAD83 / UTM zone 17N"]'
    assert runner.tile_crs_problem([utm, utm]) is None
    assert runner.tile_crs_problem([utm, " ".join(utm.split())]) is None
    assert "no coordinate system" in runner.tile_crs_problem([""])
    assert "1 of 2" in runner.tile_crs_problem([utm, "  "])
    assert "different coordinate systems" in runner.tile_crs_problem([utm, 'PROJCS["other"]'])


def test_tool_failure_message_drops_progress_and_names_a_kill():
    msg = runner.tool_failure_message("gdal_contour", -9, "0...10...20...30...40...")
    assert "killed (SIGKILL)" in msg and "memory" in msg
    assert "..." not in msg
    msg = runner.tool_failure_message("gdal_contour", 1, "0...10...ERROR 1: bad raster")
    assert msg == "gdal_contour failed (exit 1). ERROR 1: bad raster"
    assert runner.tool_failure_message("x", 2, "") == "x failed (exit 2)."


def test_contour_windows_cover_the_raster_and_overlap_one_pixel():
    assert runner.contour_windows(100, 80) == [(0, 0, 100, 80)]
    ws = runner.contour_windows(10, 10, tile=4)
    # Every pixel is inside some window, and neighbours share an edge.
    covered = set()
    for xoff, yoff, w, h in ws:
        assert xoff + w <= 10 and yoff + h <= 10
        covered |= {(x, y) for x in range(xoff, xoff + w) for y in range(yoff, yoff + h)}
    assert covered == {(x, y) for x in range(10) for y in range(10)}
    assert ws[0] == (0, 0, 5, 5) and ws[1] == (4, 0, 5, 5)
    # A trailing sliver of one pixel is already inside the previous window.
    assert runner.contour_windows(9, 9, tile=4) == [
        (0, 0, 5, 5), (4, 0, 5, 5), (0, 4, 5, 5), (4, 4, 5, 5),
    ]


def test_window_clip_box_cuts_at_the_shared_pixel_centre():
    gt = (1000.0, 2.0, 0.0, 5000.0, 0.0, -2.0)
    # First window: raster edge on the left/top, shared centre on the
    # right/bottom (pixel 40 plus half a pixel).
    assert runner.window_clip_box(gt, 100, 100, 0, 0, tile=40) == (1000.0, 4919.0, 1081.0, 5000.0)
    # The last window starts at the previous shared centre and keeps
    # the raster edge on the far side.
    assert runner.window_clip_box(gt, 100, 100, 80, 80, tile=40) == (1161.0, 4800.0, 1200.0, 4839.0)
