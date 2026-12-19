# SPDX-License-Identifier: AGPL-3.0-or-later
"""GratisGIS point-cloud analysis worker (#184 / workbench foundation).

Polls the analysis_job table and executes server-heavy primitives.
v1 ships one job kind:

  hillshade: COPC point cloud -> DEM (PDAL writers.gdal, streaming)
             -> hillshade (gdaldem) -> COG (gdal_translate) ->
             MinIO -> stamped onto the pre-created tile_layer item
             in the cog-ready state, where the EXISTING pyramid
             worker picks it up and bakes PMTiles. The analysis
             pipeline deliberately ends inside the proven
             cog->pmtiles path instead of inventing a new serving
             route.

Claiming uses FOR UPDATE SKIP LOCKED so running several workers is
safe. Every job gets its own scratch subdirectory, removed on all
exit paths. Failures mark the job failed with a human-readable
error; the portal UI surfaces it verbatim, so messages here are
written for the user, not for logs.

Job lifecycle (mirrored in the AnalysisJob docstring in
prisma/schema.prisma; keep the two in sync):

  queued            waiting for a worker. A user cancel flips it to
                    'cancelled' in the API; this worker never sees it
                    because claim_job only selects 'queued'.
  running           claimed here. The worker beats heartbeat_at on
                    claim, on every progress write, and every ~10s
                    during long silent stretches (subprocess wait
                    loops, S3 transfers), so a live worker can never
                    look dead.
  ingest/importing  vector kinds (contours, zonal-stats) hand off to
                    the API-side analysis bridge, which rides the
                    import pipeline and settles the row.
  cancel_requested  the user asked a running job to stop. Every beat
                    piggybacks a state read (single UPDATE ...
                    RETURNING); when it comes back cancel_requested
                    the beat raises JobCancelled, the active child
                    process is killed, scratch is cleaned by the
                    normal finally blocks, and the row is marked
                    'cancelled' (not failed).
  cancelled/failed/done  terminal. 'failed' is also written by the
                    reclaim sweep in the API-side bridge when
                    heartbeat_at goes stale for over 10 minutes,
                    because a SIGKILLed worker cannot flip its own
                    rows ('worker stopped responding').
"""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import uuid
from pathlib import Path

import boto3
import psycopg2
import psycopg2.extras

POLL_SECONDS = 10
SCRATCH = Path(os.environ.get("SCRATCH_DIR", "/scratch"))


def _env_num(name: str, fallback: float) -> float:
    """Positive-finite env number with a fallback, the same junk-
    tolerant contract as the api's envNum: compose passes the tuning
    knobs through as empty strings when unset in .env.prod, and an
    empty or garbage value must fall back rather than crash the
    worker at import."""
    try:
        v = float(os.environ.get(name, ""))
        return v if v > 0 and v == v else fallback
    except ValueError:
        return fallback


# Guard rails for the demo-class box (4 cores / 8 GB).
# #208: the old MAX_RASTER_CELLS single-raster refusal is gone;
# gridding is CHUNKED instead, so extent no longer bounds memory.
# GRID_CHUNK_CELLS is the per-chunk cell budget. Memory truth,
# measured on the reference box during #208 verification: the
# worker container is capped at 2.5 GiB (compose mem_limit), IDW
# accumulators run ~24 bytes/cell, and readers.copc adds >1 GiB of
# node buffering on a dense chunk; 64M cells got the first Elkins
# chunk OOM-killed by the cgroup. 24M cells (~576 MB accumulators)
# leaves the reader its headroom. The API refuses over-TIME jobs up
# front via the #205-style estimate; GRID_MAX_CHUNKS is the
# worker's defensive backstop for jobs inserted by paths that
# forget to estimate.
GRID_CHUNK_CELLS = int(_env_num("GRID_CHUNK_CELLS", 24_000_000))
# Overlap ring so chunk-edge cells interpolate with the same
# neighborhood as the unchunked grid (writers.gdal window_size 3
# needs a few cells of context; 8 is ample and cheap).
GRID_CHUNK_BUFFER_CELLS = int(_env_num("GRID_CHUNK_BUFFER_CELLS", 8))
GRID_MAX_CHUNKS = int(_env_num("GRID_MAX_CHUNKS", 512))
# Viewshed stays a single-raster op (gdal_viewshed holds the whole
# window), so it keeps the old single-raster cap. The API validates
# too; the worker re-checks because jobs could be inserted by
# future paths that forget.
VIEWSHED_MAX_CELLS = 12000 * 12000
# How often an idle worker re-runs the scratch sweep.
RECLAIM_EVERY_SECONDS = 600
# Zonal stats reads the whole band into this process (float64 values,
# an Int32 zone mask and the masked copies: about 30 bytes a cell), in
# a container capped at 2.5 GB. Refuse above this instead of being
# OOM-killed and leaving the job "running" until the sweep.
ZONAL_MAX_CELLS = 40_000_000

# Disk safety for the point cloud merge (#203). A merge downloads
# every source tile into scratch AND untwine builds a large out-of-
# core temp on top of that, empirically well over the compressed
# input size (LAZ decompresses ~10x). Without a guard, a merge that
# is too big for the scratch disk fills it and, when scratch shares
# a volume with MinIO, endangers live object storage. So:
#   - before downloading, require free scratch of at least
#     SCRATCH_SAFETY_FACTOR x the total source size, or fail fast with
#     a plain-language message.
#   - never let free space fall below SCRATCH_MIN_RESERVE_BYTES mid-
#     run: checked in the download loop and by a watchdog around
#     untwine, which kills the merge rather than fill the disk.
# Both are env-tunable so an operator with a big dedicated scratch
# disk can loosen them.
SCRATCH_SAFETY_FACTOR = _env_num("MERGE_SCRATCH_FACTOR", 5)
SCRATCH_MIN_RESERVE_BYTES = int(_env_num("MERGE_MIN_FREE_GB", 10)) * 1024**3
# Wall-clock ceiling for a single merge's untwine pass. The small
# analysis jobs use a 1h subprocess timeout; a large point cloud
# merge legitimately runs much longer (303 tiles / 16GB was still
# building past an hour), so copc-build gets its own generous,
# tunable budget. #205 will estimate the real time up front and
# reject a merge that would blow this, instead of dying at the wall.
MERGE_TIMEOUT_SEC = int(_env_num("MERGE_TIMEOUT_SEC", 14400))
# Point-cloud gridding (PDAL writers.gdal) for hillshade / elevation /
# height maps reads every point in a single pass; on a large cloud it
# legitimately runs past the small analysis jobs' 1h subprocess
# timeout (the 1.88B-point Elkins DTM grid was still going at 1h and
# got killed). Give the gridding its own generous, tunable ceiling,
# same shape as the merge budget. #208 (chunked gridding) is the
# structural fix that bounds this; this just stops the wall from
# killing a working grid meanwhile.
ANALYSIS_TIMEOUT_SEC = int(_env_num("ANALYSIS_TIMEOUT_SEC", 14400))
# Imagery mosaic (#199): same shape as the merge budget. The GDAL
# half (per-source warp + COG translate) runs long on county-scale
# imagery; the API's MOSAIC_* cost model estimates against this wall
# and refuses up front what cannot finish inside it.
MOSAIC_TIMEOUT_SEC = int(_env_num("MOSAIC_TIMEOUT_SEC", 14400))
# Scratch need relative to summed source bytes: sources + warped
# copies + the COG output + VRT overhead. Imagery has no untwine
# out-of-core blowup, so the factor sits below the lidar one.
MOSAIC_SCRATCH_FACTOR = _env_num("MOSAIC_SCRATCH_FACTOR", 4)
GIB = 1024**3


class JobCancelled(Exception):
    """The user asked this job to stop. Raised out of a heartbeat,
    handled by the main loop as a clean 'cancelled' exit, never as
    a failure."""


def is_cancel_requested(state: object) -> bool:
    """Pure predicate for the piggybacked state read on each beat.
    Kept as its own function so the cancel semantics are unit
    testable without a database."""
    return state == "cancel_requested"


def log(msg: str) -> None:
    print(msg, flush=True)


def db_connect_url() -> str:
    """The database login for this worker.

    On the hosted service (one install, many organizations) the worker
    serves every organization and writes the storage ledger, so it
    connects as the system login, which row-level security does not
    apply to. SYSTEM_DATABASE_URL is empty or unset on a self-hosted
    install, which has one login: DATABASE_URL.
    """
    return os.environ.get("SYSTEM_DATABASE_URL", "").strip() or os.environ["DATABASE_URL"]


def db_connect():
    return psycopg2.connect(db_connect_url())


def s3_client():
    return boto3.client(
        "s3",
        endpoint_url=os.environ.get("MINIO_ENDPOINT", "http://minio:9000"),
        aws_access_key_id=os.environ["MINIO_ACCESS_KEY"],
        aws_secret_access_key=os.environ["MINIO_SECRET_KEY"],
    )


BUCKET = os.environ.get("MINIO_BUCKET", "gratisgis")


def kill_proc(proc) -> None:
    """Kill a child and reap it. Children here are direct processes
    (Popen without a new session or process group; PDAL, GDAL and
    untwine do work in threads, not grandchild processes), so
    proc.kill() reaches everything. The wait prevents zombies when
    we unwind on cancel or timeout."""
    try:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=30)
    except Exception:
        pass


def run(
    cmd: list[str],
    cwd: Path,
    conn=None,
    job_id: str | None = None,
    timeout: int = 3600,
    capture_stdout: bool = False,
    env: dict[str, str] | None = None,
) -> str | None:
    """Run a tool to completion, raising with its output tail on
    failure. Formerly a blocking subprocess.run; now a Popen + wait
    loop so that, when conn/job_id are given, the job's heartbeat
    stays fresh while the tool runs. Even the "short" GDAL steps
    (gdalwarp to the web tiling scheme, COG translate) legitimately
    run for many silent minutes on county-sized rasters, and without
    beats the reclaim sweep would shoot a healthy job at the
    10-minute mark. The beat also carries the cancel check, so a
    user cancel kills the active tool within ~10s.

    Output goes to temp files, not pipes, same rationale as
    run_long: an undrained pipe deadlocks a chatty child. With
    capture_stdout=True the child's stdout is read back and
    returned (pdal info metadata, a few KB)."""
    log(f"  $ {' '.join(cmd)}")
    with tempfile.TemporaryFile(dir=str(cwd)) as out_f, \
            tempfile.TemporaryFile(dir=str(cwd)) as err_f:
        proc = subprocess.Popen(
            cmd,
            cwd=str(cwd),
            stdout=out_f,
            stderr=err_f,
            env={**os.environ, **env} if env else None,
        )
        deadline = time.time() + timeout
        try:
            while True:
                try:
                    proc.wait(timeout=POLL_SECONDS)
                    break
                except subprocess.TimeoutExpired:
                    pass
                if conn is not None and job_id is not None:
                    # Beat without touching progress; raises
                    # JobCancelled on a user cancel and the finally
                    # below kills the child.
                    tool_beat(conn, job_id, None)
                if time.time() > deadline:
                    kill_proc(proc)
                    raise RuntimeError(
                        f"{cmd[0]} ran longer than {timeout // 60} minutes "
                        "and was stopped."
                    )
        finally:
            kill_proc(proc)
        if proc.returncode != 0:
            tail = output_tail(err_f) or output_tail(out_f)
            raise RuntimeError(tool_failure_message(cmd[0], proc.returncode, tail))
        if capture_stdout:
            out_f.seek(0)
            return out_f.read().decode("utf-8", errors="replace")
        return None


_PROGRESS_NOISE = re.compile(r"(?:\d+\.\.\.)+(?:\s*-?\s*done\.?)?")


def tool_failure_message(tool: str, returncode: int, tail: str) -> str:
    """Plain failure text for a tool that exited non-zero.

    GDAL prints its 0...10...20 progress meter to the same stream as
    its errors, so a tool that dies mid-run left only that meter in
    the job error. Strip it, and say so when the process was killed
    by a signal: SIGKILL (-9) with no message is the kernel's
    out-of-memory kill, the usual end of a big raster on a small box.
    """
    detail = _PROGRESS_NOISE.sub("", tail or "").strip()
    if returncode < 0:
        try:
            sig = signal.Signals(-returncode).name
        except ValueError:
            sig = f"signal {-returncode}"
        hint = (
            " It was most likely stopped for lack of memory."
            if -returncode == signal.SIGKILL
            else ""
        )
        base = f"{tool} was killed ({sig}).{hint}"
    else:
        base = f"{tool} failed (exit {returncode})."
    return f"{base} {detail}".strip() if detail else base


def free_bytes(path: Path) -> int:
    """Free bytes on the filesystem holding `path`."""
    return shutil.disk_usage(str(path)).free


def output_tail(handle, limit: int = 800) -> str:
    # Last `limit` characters of a child-output temp file, decoded
    # leniently. Reads a few bytes more than `limit` so a multi-byte
    # character split at the seek point cannot eat into the tail.
    try:
        size = handle.seek(0, os.SEEK_END)
        handle.seek(max(0, size - 4 * limit))
        return handle.read().decode("utf-8", errors="replace")[-limit:].strip()
    except Exception:
        return ""


def run_long(
    cmd: list[str],
    cwd: Path,
    conn,
    job_id: str,
    timeout: int,
    prog_from: int,
    prog_to: int,
    tau: float = 1200.0,
) -> None:
    """Run a long, single-shot tool (a PDAL gridding pass) that emits
    no progress of its own. Popen + poll so we can (a) honor a
    generous timeout instead of the 1h subprocess default that was
    silently killing large grids, and (b) creep the job progress from
    prog_from toward prog_to on a time curve so the UI shows movement
    instead of a frozen percentage. The curve is asymptotic
    (1 - e^-t/tau), so it never claims to finish early; the caller
    sets the real prog_to once the process actually returns. Same
    failure contract as run()."""
    log(
        f"  $ {' '.join(cmd)}  "
        f"(long-running, <{timeout // 3600}h, progress {prog_from}->{prog_to})"
    )
    # Child stdout/stderr go to temp files, not pipes. A pipe that
    # nobody drains while the child runs fills its 64KB kernel buffer
    # and blocks the child forever; chatty tools hit that wall, hung,
    # and then died at the deadline with a misleading timeout error.
    # Files have no backpressure, and the error tail is read after
    # exit. They live in the job's work dir so they sit on the
    # watched scratch disk and any leftovers ride the existing
    # rmtree cleanup.
    with tempfile.TemporaryFile(dir=str(cwd)) as out_f, \
            tempfile.TemporaryFile(dir=str(cwd)) as err_f:
        proc = subprocess.Popen(cmd, cwd=str(cwd), stdout=out_f, stderr=err_f)
        t0 = time.time()
        deadline = t0 + timeout
        last = -1
        try:
            while True:
                try:
                    proc.wait(timeout=POLL_SECONDS)
                    break
                except subprocess.TimeoutExpired:
                    pass
                elapsed = time.time() - t0
                frac = 1.0 - math.exp(-elapsed / tau)
                pct = min(
                    prog_from + int((prog_to - prog_from) * frac), prog_to - 1
                )
                # Beat EVERY pass, not only when the percentage moved:
                # near the curve's asymptote pct can sit still for many
                # minutes, and heartbeat_at is what keeps the reclaim
                # sweep from shooting a long, healthy grid. pct=None
                # writes just the beat. The beat also carries the
                # cancel check; the finally kills the child on the way out.
                tool_beat(conn, job_id, pct if pct != last else None)
                last = pct
                if time.time() > deadline:
                    kill_proc(proc)
                    raise RuntimeError(
                        f"The gridding step ran longer than {timeout // 3600} "
                        "hours and was stopped. Try a coarser resolution or a "
                        "smaller area."
                    )
        finally:
            kill_proc(proc)
        if proc.returncode != 0:
            err = output_tail(err_f) or output_tail(out_f)
            raise RuntimeError(f"{cmd[0]} failed: {err}")


def run_with_disk_watchdog(
    cmd: list[str],
    cwd: Path,
    watch: Path,
    reserve: int,
    timeout: int = 3600,
    conn=None,
    job_id: str | None = None,
) -> None:
    """Run a long tool while watching free space on `watch`. If free
    space falls below `reserve`, kill the process and raise rather
    than let it fill the disk (which, on a volume shared with MinIO,
    would take down live storage). With conn/job_id, the watch loop
    also beats the job heartbeat (an untwine pass runs for hours
    with no other DB writes) and honors a user cancel. Same failure
    contract as run()."""
    log(
        f"  $ {' '.join(cmd)}  "
        f"(watchdog: keep >{reserve // GIB}GB free, <{timeout // 3600}h)"
    )
    # Temp files instead of pipes, same rationale as run_long: an
    # undrained pipe deadlocks a chatty child (untwine logs per tile,
    # so hundreds of tiles overflow the 64KB pipe buffer) and the
    # watchdog then kills a healthy merge with a bogus timeout.
    with tempfile.TemporaryFile(dir=str(cwd)) as out_f, \
            tempfile.TemporaryFile(dir=str(cwd)) as err_f:
        proc = subprocess.Popen(cmd, cwd=str(cwd), stdout=out_f, stderr=err_f)
        deadline = time.time() + timeout
        last_beat = 0.0
        try:
            while True:
                try:
                    proc.wait(timeout=5)
                    break
                except subprocess.TimeoutExpired:
                    pass
                if free_bytes(watch) < reserve:
                    kill_proc(proc)
                    raise RuntimeError(
                        "Stopped the merge to protect the disk: free working "
                        f"space dropped below {reserve // GIB}GB. This set of "
                        "tiles needs more scratch space than is available. "
                        "Use fewer tiles or a larger scratch disk."
                    )
                now = time.monotonic()
                if (
                    conn is not None
                    and job_id is not None
                    and now - last_beat >= POLL_SECONDS
                ):
                    last_beat = now
                    tool_beat(conn, job_id, None)  # finally kills untwine on the way out
                if time.time() > deadline:
                    kill_proc(proc)
                    raise RuntimeError(
                        f"The merge ran longer than {timeout // 3600} hours "
                        "and was stopped. This area is very large; try fewer "
                        "tiles."
                    )
        finally:
            kill_proc(proc)
        if proc.returncode != 0:
            err = output_tail(err_f) or output_tail(out_f)
            raise RuntimeError(f"{cmd[0]} failed: {err}")


class JobLost(Exception):
    """This process no longer holds the analysis row's claim token."""


# job id -> claim token for the worker process that claimed it.
_leases: dict[str, str] = {}
# Set around a handler so item writes can refuse a stale owner.
_current_job_id: str | None = None


def remember_lease(job_id: str, token: str) -> None:
    _leases[str(job_id)] = token


def forget_lease(job_id: str) -> None:
    _leases.pop(str(job_id), None)


def lease_for(job_id: str) -> str | None:
    return _leases.get(str(job_id))


def present_lease(cur, token: str) -> None:
    """Show the token to the lease trigger in this transaction."""
    cur.execute(
        "SELECT set_config('gratis.claim_token', %s, true)",
        (token,),
    )


def owns_job(conn, job_id: str, token: str | None = None) -> bool:
    token = token if token is not None else lease_for(job_id)
    if not token:
        return False
    with conn.cursor() as cur:
        present_lease(cur, token)
        cur.execute(
            """
            SELECT 1 FROM analysis_job
            WHERE id = %s
              AND claim_token = %s::uuid
              AND state IN ('running', 'cancel_requested')
            """,
            (job_id, token),
        )
        owned = cur.fetchone() is not None
    # Same as item_data: do not leave the read transaction open.
    conn.commit()
    return owned


def require_lease(conn, job_id: str) -> str:
    token = lease_for(job_id)
    if not token or not owns_job(conn, job_id, token):
        raise JobLost()
    return token


def tool_beat(conn, job_id: str, pct: int | None) -> None:
    """A beat from inside a tool's wait loop.

    A cancel or a lost lease stops the tool (the caller's finally kills
    it). A database error is rolled back so later beats can work; a
    closed connection stops the tool too. Swallowing everything let a
    reclaimed job run its tool for hours with every beat failing.
    """
    try:
        set_progress(conn, job_id, pct)
    except (JobCancelled, JobLost):
        raise
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        if getattr(conn, "closed", 0):
            raise RuntimeError(
                "Lost the database connection while the tool was running."
            )


def set_progress(conn, job_id: str, pct: int | None) -> None:
    """Progress write, liveness beat, and cancel check in ONE round
    trip. The write matches this worker's claim token and a state
    this worker still owns. A reclaimed row, or a row a newer claim
    is running, updates zero rows and raises JobLost so this process
    does not publish a result for the new owner.
    """
    token = lease_for(job_id)
    if not token:
        raise JobLost()
    with conn.cursor() as cur:
        present_lease(cur, token)
        if pct is None:
            cur.execute(
                "UPDATE analysis_job SET heartbeat_at = now() "
                "WHERE id = %s AND claim_token = %s::uuid "
                "AND state IN ('running', 'cancel_requested') "
                "RETURNING state",
                (job_id, token),
            )
        else:
            cur.execute(
                "UPDATE analysis_job "
                "SET progress = %s, heartbeat_at = now() "
                "WHERE id = %s AND claim_token = %s::uuid "
                "AND state IN ('running', 'cancel_requested') "
                "RETURNING state",
                (pct, job_id, token),
            )
        row = cur.fetchone()
    conn.commit()
    if row is None:
        raise JobLost()
    if is_cancel_requested(row[0]):
        raise JobCancelled()


class TransferBeat:
    """boto3 progress callback that keeps heartbeat_at fresh during
    long S3 downloads/uploads. A 16GB COPC on a slow disk moves for
    well over the 10-minute reclaim window with no other DB writes,
    which would get a healthy job shot. Runs on s3transfer's worker
    threads, so it uses its OWN connection (psycopg2 connections are
    not thread safe) behind a lock (multipart transfers call back
    from several threads at once), throttled to the normal beat
    cadence.

    A user cancel seen here raises JobCancelled inside the transfer
    thread, which s3transfer surfaces by failing the transfer; the
    handler's normal unwind takes over. Callers should re-raise
    JobCancelled after a failed transfer when `cancelled` is set,
    since boto3 may wrap the original exception.
    """

    def __init__(self, job_id: str):
        self.job_id = job_id
        self.lock = threading.Lock()
        # The claim/last step just beat; wait a full interval.
        self.last = time.monotonic()
        self.conn = None
        self.cancelled = False

    def __call__(self, _bytes_amount: int) -> None:
        with self.lock:
            if self.cancelled:
                raise JobCancelled()
            now = time.monotonic()
            if now - self.last < POLL_SECONDS:
                return
            self.last = now
            try:
                if self.conn is None or self.conn.closed:
                    self.conn = db_connect()
                token = lease_for(self.job_id)
                if not token:
                    self.cancelled = True
                    raise JobLost()
                with self.conn.cursor() as cur:
                    present_lease(cur, token)
                    cur.execute(
                        "UPDATE analysis_job SET heartbeat_at = now() "
                        "WHERE id = %s AND claim_token = %s::uuid "
                        "AND state IN ('running', 'cancel_requested') "
                        "RETURNING state",
                        (self.job_id, token),
                    )
                    row = cur.fetchone()
                self.conn.commit()
                if row is None:
                    self.cancelled = True
                    raise JobLost()
                if is_cancel_requested(row[0]):
                    self.cancelled = True
                    raise JobCancelled()
            except (JobCancelled, JobLost):
                raise
            except Exception:
                # Liveness is best effort here; a beat that cannot
                # reach the DB must not kill a healthy transfer.
                try:
                    if self.conn is not None:
                        self.conn.close()
                except Exception:
                    pass
                self.conn = None

    def close(self) -> None:
        with self.lock:
            if self.conn is not None:
                try:
                    self.conn.close()
                except Exception:
                    pass
                self.conn = None


def transfer_file(
    s3, op: str, key: str, path: Path, job_id: str, beat=None, **kw
) -> None:
    """download_file / upload_file with a TransferBeat attached, and
    the cancel signal re-raised as JobCancelled even when boto3
    wraps the callback's exception. Pass a shared `beat` for
    many-file loops (the merge downloads hundreds of tiles) so they
    reuse one beat connection instead of opening one per file."""
    owned = beat is None
    if beat is None:
        beat = TransferBeat(job_id)
    try:
        if op == "download":
            s3.download_file(BUCKET, key, str(path), Callback=beat)
        else:
            s3.upload_file(str(path), BUCKET, key, Callback=beat, **kw)
    except JobCancelled:
        raise
    except Exception:
        if beat.cancelled:
            raise JobCancelled()
        raise
    finally:
        if owned:
            beat.close()


def reclaim_abandoned_scratch(conn) -> int:
    """Remove job scratch dirs whose job is no longer alive (#206).

    Every handler works under SCRATCH/job-<id> (or copc-<id> for the
    merge) and removes its own dir in a finally, but a SIGKILL, an
    OOM, or a redeploy mid-job skips finally, and the partial
    downloads sit on the scratch volume forever. On a 300-tile merge
    that is real gigabytes on the same volume the disk guards (#203)
    are trying to protect.

    Keyed on the database rather than on "we just started, nothing
    can be running": that shortcut is only true for a single worker,
    and two workers already run against this table elsewhere in the
    stack. A dir survives only when its job row is genuinely in
    flight ('running' / 'cancel_requested') AND its heartbeat is
    fresh, the same liveness test the API-side reclaim sweep applies
    to the row itself. Unparseable dir names are left alone; scratch
    is shared machinery and this function only claims to understand
    its own naming.
    """
    removed = 0
    # colorize- too: do_colorize works in SCRATCH/colorize-<id>, and an
    # interrupted one was never cleaned.
    prefixes = ("job-", "copc-", "mosaic-", "colorize-")
    try:
        entries = [
            p for p in SCRATCH.iterdir()
            if p.is_dir() and p.name.startswith(prefixes)
        ]
    except OSError as err:
        log(f"scratch reclaim: cannot list {SCRATCH}: {err}")
        return 0
    for path in entries:
        job_id = path.name.split("-", 1)[1]
        if not job_id:
            continue
        alive = False
        try:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT 1 FROM analysis_job
                    WHERE id = %s
                      AND state IN ('running', 'cancel_requested')
                      AND COALESCE(heartbeat_at, started_at, created_at)
                          > now() - interval '10 minutes'
                    """,
                    (job_id,),
                )
                alive = cur.fetchone() is not None
            conn.commit()
        except psycopg2.Error:
            conn.rollback()
            # Includes a non-UUID dir name failing the id cast: not
            # ours to judge, leave it.
            continue
        if alive:
            continue
        try:
            shutil.rmtree(path)
            removed += 1
            log(f"scratch reclaim: removed abandoned {path.name}")
        except OSError as err:
            log(f"scratch reclaim: could not remove {path.name}: {err}")
    return removed


def claim_job(conn):
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        if os.environ.get("GRATIS_TENANCY", "").strip().lower() == "multi":
            # Many orgs on one install: claim_next_job takes turns between
            # orgs and skips an org at its running cap. It returns the id
            # of a row it has locked in this transaction.
            cur.execute("SELECT claim_next_job('analysis_job') AS id")
            picked = cur.fetchone()
            if picked is None or picked["id"] is None:
                conn.commit()
                return None
            cur.execute("SELECT * FROM analysis_job WHERE id = %s", (picked["id"],))
        else:
            cur.execute(
                """
                SELECT * FROM analysis_job
                WHERE state = 'queued'
                ORDER BY created_at
                LIMIT 1
                FOR UPDATE SKIP LOCKED
                """
            )
        job = cur.fetchone()
        if job is None:
            conn.commit()
            return None
        # heartbeat_at starts at claim time so the reclaim window
        # opens from the moment this worker owns the row, not from
        # its first progress write.
        token = str(uuid.uuid4())
        cur.execute(
            """
            UPDATE analysis_job
            SET state = 'running', started_at = now(),
                heartbeat_at = now(), progress = 1,
                claim_token = %s
            WHERE id = %s
            """,
            (token, job["id"]),
        )
        job["claim_token"] = token
        remember_lease(str(job["id"]), token)
    conn.commit()
    return job


def mark_cancelled(conn, job_id: str, claim_token: str | None = None) -> None:
    """Terminal stamp for a user cancel. Only the claim that still
    owns the row may write it, so a newer running owner is left alone."""
    token = claim_token or lease_for(job_id)
    if not token:
        return
    with conn.cursor() as cur:
        present_lease(cur, token)
        cur.execute(
            """
            UPDATE analysis_job
            SET state = 'cancelled', finished_at = now()
            WHERE id = %s
              AND claim_token = %s::uuid
              AND state IN ('running', 'cancel_requested')
            """,
            (job_id, token),
        )
    conn.commit()


def finish_job(conn, job_id: str, error: str | None, claim_token: str | None = None) -> bool:
    """Terminal stamp for the worker that owns the row.

    The token must match exactly. A NULL argument or a NULL column
    does not match, so a stale owner cannot finish a row that was
    reclaimed and claimed again. Returns whether a row changed.
    """
    token = claim_token or lease_for(job_id)
    if not token:
        return False
    with conn.cursor() as cur:
        present_lease(cur, token)
        if error is None:
            cur.execute(
                """
                UPDATE analysis_job
                SET state = 'done', progress = 100, finished_at = now()
                WHERE id = %s
                  AND claim_token = %s::uuid
                  AND state IN ('running', 'cancel_requested')
                """,
                (job_id, token),
            )
        else:
            cur.execute(
                """
                UPDATE analysis_job
                SET state = 'failed', error = %s, finished_at = now()
                WHERE id = %s
                  AND claim_token = %s::uuid
                  AND state IN ('running', 'cancel_requested')
                """,
                (error[:2000], job_id, token),
            )
        changed = cur.rowcount
    conn.commit()
    return changed == 1


def zonal_too_large(width: int, height: int) -> bool:
    return width * height > ZONAL_MAX_CELLS


def mercator_units_per_meter(lat_deg: float) -> float:
    """Web mercator raster units per ground meter at a latitude."""
    c = math.cos(math.radians(max(-85.0, min(85.0, lat_deg))))
    return 1.0 / c


def mercator_y_to_lat(y: float) -> float:
    """Latitude in degrees of a web mercator y."""
    return math.degrees(math.atan(math.sinh(y / 6378137.0)))


def item_data(conn, item_id: str) -> dict:
    with conn.cursor() as cur:
        cur.execute(
            'SELECT data_json FROM item WHERE id = %s AND deleted_at IS NULL',
            (item_id,),
        )
        row = cur.fetchone()
    # End the read transaction. Left open, the main connection sat idle
    # in transaction through the whole first download (beats use their
    # own connection), and Postgres's idle_in_transaction timeout (5
    # minutes on the VPS) killed it, failing every large job after the
    # download. Not autocommit: present_lease needs a transaction.
    conn.commit()
    if row is None:
        raise RuntimeError("Source item no longer exists.")
    return row[0] or {}


def item_source(conn, item_id: str) -> tuple[dict, str]:
    """A source item's data and its org, in one read. The org is what
    the item's file keys must name (see pinned_source_key)."""
    with conn.cursor() as cur:
        cur.execute(
            "SELECT data_json, org_id::text FROM item WHERE id = %s AND deleted_at IS NULL",
            (item_id,),
        )
        row = cur.fetchone()
    # Same reason as item_data: never leave the read transaction open.
    conn.commit()
    if row is None:
        raise RuntimeError("Source item no longer exists.")
    return (row[0] or {}), row[1]


def merge_item_data(conn, item_id: str, patch: dict) -> None:
    # Merge `patch` into item.data_json instead of replacing the
    # whole document. Jobs here run for hours, and the API keeps
    # writing to the same item meanwhile; a wholesale write of a dict
    # the worker computed (or snapshotted at job start) silently
    # erases those concurrent changes. The jsonb || merge only
    # touches the keys the worker owns, so everything else survives.
    #
    # The claim check and the item write are one statement. A prior
    # SELECT then a later UPDATE lets a reclaim land in between and
    # the stale worker still publish. FOR UPDATE on the job row makes
    # the reclaim wait, then the EXISTS sees the token that committed.
    job_id = _current_job_id
    token = lease_for(job_id) if job_id is not None else None
    if job_id is not None and not token:
        raise JobLost()
    with conn.cursor() as cur:
        if job_id is not None:
            present_lease(cur, token)
            cur.execute(
                """
                WITH held AS (
                  SELECT id FROM analysis_job
                  WHERE id = %s
                    AND claim_token = %s::uuid
                    AND state IN ('running', 'cancel_requested')
                  FOR UPDATE
                )
                UPDATE item
                SET data_json = data_json || %s::jsonb, updated_at = now()
                WHERE id = %s
                  AND EXISTS (SELECT 1 FROM held)
                """,
                (job_id, token, json.dumps(patch), item_id),
            )
            if cur.rowcount != 1:
                conn.rollback()
                raise JobLost()
        else:
            cur.execute(
                """
                UPDATE item
                SET data_json = data_json || %s::jsonb, updated_at = now()
                WHERE id = %s
                """,
                (json.dumps(patch), item_id),
            )
    conn.commit()


# Job kinds whose pre-created target item must not stay a blank husk
# when the job fails; main() stamps it via stamp_target_failed. The
# raster kinds own a tile_layer stub only this worker fills in.
# contours and zonal-stats own a data_layer the API-side analysis
# bridge imports into; a failure before that hand-off used to leave
# it as a layer with zero features and no explanation. The other
# kinds are excluded on purpose: copc-build stamps its own item with
# a tailored message inside its handler, and sam-embed has no target
# item at all.
RASTER_TARGET_KINDS = {
    "hillshade",
    "elevation",
    "viewshed",
    "steepness",
    "heightmap",
    # #186: point_cloud stub with the same dedicated-target husk stamp.
    "colorize",
    # Vector kinds: the target is a data_layer (see above).
    "contours",
    "zonal-stats",
}



_ORG_UUID = re.compile(r"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")

# The object key layout, mirrored from
# apps/portal-api/src/storage/object-keys.ts (the shared parser on the
# API side). Both sides are tested against the same cases in
# apps/portal-api/src/storage/object-key-cases.json.
OBJECT_KINDS = frozenset(
    {
        "item-thumb",
        "group-thumb",
        "user-avatar",
        "org-hero",
        "feature-attachment",
        "item-file",
        "item-tile-layer",
        "item-point-cloud",
        "map-icon",
        "feedback-screenshot",
        "offline-package",
        "analysis-artifact",
        "sam-embed",
        "ingest-upload",
    }
)
ORG_SEGMENT = "o"
MAX_OBJECT_KEY_LENGTH = 512
# Suffixes a kind may carry after its UUID; every other kind has none.
KIND_SUFFIXES = {"map-icon": ("", ".png"), "analysis-artifact": ("", ".geojson")}

TILE_LAYER_KIND = "item-tile-layer"
POINT_CLOUD_KIND = "item-point-cloud"


def parse_object_key(key):
    """(kind, org_id or None, rest) for a key this install could have
    written, else None. Same rules as parseObjectKey in the API:
    printable ASCII only, no `%` or backslash, no empty, `.` or `..`
    segment, a known kind, and for `<kind>/o/<orgId>/...` a lowercase
    org UUID followed by at least one segment."""
    if not isinstance(key, str) or not key or len(key) > MAX_OBJECT_KEY_LENGTH:
        return None
    for ch in key:
        c = ord(ch)
        if c < 0x21 or c > 0x7E or ch in "%\\":
            return None
    segments = key.split("/")
    if any(seg in ("", ".", "..") for seg in segments):
        return None
    kind = segments[0]
    if kind not in OBJECT_KINDS or len(segments) < 2:
        return None
    if segments[1] == ORG_SEGMENT:
        if len(segments) < 4 or not _ORG_UUID.match(segments[2]):
            return None
        return (kind, segments[2], "/".join(segments[3:]))
    return (kind, None, "/".join(segments[1:]))


def key_may_belong_to_org(key, org_id) -> bool:
    """True when `key` is well formed and, if it names an org, names
    `org_id`. Older keys name none and keep their earlier checks."""
    parsed = parse_object_key(key)
    return parsed is not None and (parsed[1] is None or parsed[1] == str(org_id or ""))


def require_job_key(key, org_id, kind: str, what: str) -> str:
    """A key a job was handed. It must parse and be of `kind`; in the
    org layout it must also name `org_id`, the org of the item that
    authorised the job: this worker reads with credentials that can
    read the whole bucket. Older keys of `kind` are passed through as
    before."""
    parsed = parse_object_key(key)
    if parsed is None or parsed[0] != kind:
        raise RuntimeError(f"{what} is not a stored file of the expected type, so it was not read.")
    if parsed[1] is not None and parsed[1] != str(org_id or ""):
        raise RuntimeError(f"{what} is not stored with this layer's files, so it was not read.")
    return key


def org_prefix(kind: str, org_id) -> str:
    """Prefix of new objects of `kind` owned by `org_id`. Same layout as
    apps/portal-api/src/storage/object-keys.ts: the kind first (the
    bucket's public-read rules match on it), then `o/<orgId>/`."""
    if kind not in OBJECT_KINDS:
        raise RuntimeError(f"Unknown object kind: {kind}")
    org = str(org_id or "")
    if not _ORG_UUID.match(org):
        raise RuntimeError("This job has no organization to store its result under.")
    return f"{kind}/{ORG_SEGMENT}/{org}/"


def storage_key(kind: str, org_id, suffix: str = "") -> str:
    """Key for a new object: `<kind>/o/<orgId>/<uuid><suffix>`."""
    if suffix not in KIND_SUFFIXES.get(kind, ("",)):
        raise RuntimeError(f"Kind {kind} does not take the suffix {suffix!r}")
    return f"{org_prefix(kind, org_id)}{uuid.uuid4()}{suffix}"


def _rollback_ledger(conn) -> None:
    try:
        with conn.cursor() as cur:
            cur.execute("ROLLBACK TO SAVEPOINT usage_ledger")
        conn.commit()
    except Exception:  # noqa: BLE001 - the connection is reset by the caller's next error path
        conn.rollback()


def ledger_record(conn, key: str, org_id, kind: str, size: int, item_id=None) -> None:
    """Count a stored object in its org's storage usage (the same
    statements as the API's usage ledger). A key written again, or
    written again after it was marked deleted, updates its row and the
    totals by the difference. Never fails the job: the API's daily
    reconcile records anything missed here."""
    # Committed at once so the org's totals row is not held locked
    # while the job runs on. A savepoint keeps a failure here from
    # rolling back anything else on this connection.
    org = str(org_id)
    size = int(size)
    try:
        with conn.cursor() as cur:
            cur.execute("SAVEPOINT usage_ledger")
            cur.execute(
                "INSERT INTO storage_object (key, org_id, kind, bytes, item_id) "
                "VALUES (%s, %s::uuid, %s, %s, %s::uuid) "
                "ON CONFLICT (key) DO NOTHING RETURNING bytes",
                (key, org, kind, size, item_id),
            )
            if cur.fetchone() is not None:
                delta, objects = size, 1
            else:
                # The row exists. Lock it, read the old values and write
                # the new ones in one statement, filtered by the org so
                # another org's row is never changed.
                cur.execute(
                    "UPDATE storage_object s SET bytes = %s, deleted_at = NULL, "
                    "item_id = COALESCE(%s::uuid, s.item_id) "
                    "FROM (SELECT key, bytes, deleted_at FROM storage_object "
                    "WHERE key = %s AND org_id = %s::uuid FOR UPDATE) old "
                    "WHERE s.key = old.key "
                    "RETURNING old.bytes, old.deleted_at IS NOT NULL",
                    (size, item_id, key, org),
                )
                prev = cur.fetchone()
                if prev is None:
                    log(f"  usage ledger: {key} is recorded for another organization; left unchanged")
                    delta, objects = 0, 0
                elif prev[1]:
                    delta, objects = size, 1
                else:
                    delta, objects = size - int(prev[0]), 0
            if delta != 0 or objects != 0:
                cur.execute(
                    "INSERT INTO org_storage_usage (org_id, bytes, objects, updated_at) "
                    "VALUES (%s::uuid, %s, %s, now()) "
                    "ON CONFLICT (org_id) DO UPDATE SET "
                    "bytes = org_storage_usage.bytes + EXCLUDED.bytes, "
                    "objects = org_storage_usage.objects + EXCLUDED.objects, updated_at = now()",
                    (org, delta, objects),
                )
        conn.commit()
    except Exception as err:  # noqa: BLE001 - usage is best effort
        _rollback_ledger(conn)
        log(f"  usage ledger: could not record {key}: {err}")


def ledger_deleted(conn, key: str, org_id) -> None:
    """Take a deleted object off its org's storage usage."""
    try:
        with conn.cursor() as cur:
            cur.execute("SAVEPOINT usage_ledger")
            cur.execute(
                "UPDATE storage_object SET deleted_at = now() "
                "WHERE key = %s AND org_id = %s::uuid AND deleted_at IS NULL "
                "RETURNING bytes",
                (key, str(org_id)),
            )
            row = cur.fetchone()
            if row is not None:
                cur.execute(
                    "UPDATE org_storage_usage SET bytes = bytes - %s, "
                    "objects = objects - 1, updated_at = now() WHERE org_id = %s::uuid",
                    (int(row[0]), str(org_id)),
                )
        conn.commit()
    except Exception as err:  # noqa: BLE001 - usage is best effort
        _rollback_ledger(conn)
        log(f"  usage ledger: could not mark {key} deleted: {err}")


def pinned_source_key(data: dict, kind: str, *fields: str, org_id) -> str | None:
    """The first non-empty key among `fields`, refused unless it is a
    key of `kind` and, in the org layout, names `org_id` (the org of
    the source item).

    Source item data is owner-writable through the generic items PATCH,
    and this worker downloads with service credentials that can read
    the whole bucket. Without the pin an owner could point a source at
    another org's raster, an analysis artifact, or a feedback
    screenshot, run an analysis over it, and get the derived result
    written into an item they own. The serve path pins the same way.
    Returns None when no field is set, so callers keep their own
    "has no file" message.
    """
    for field in fields:
        key = data.get(field)
        if not key:
            continue
        parsed = parse_object_key(key)
        if parsed is None or parsed[0] != kind or not key_may_belong_to_org(key, org_id):
            raise RuntimeError(
                "This layer's file is not stored where this kind of layer "
                "keeps its files, so it was not read."
            )
        return key
    return None


def stamp_target_failed(conn, job, error: str) -> None:
    """Mark a failed job's pre-created target item as failed.

    Mirrors the copc-build failure stamp: processingState 'failed'
    plus a plain-language processingError, merged into data_json so
    concurrent API writes survive. Best-effort: the job row already
    carries the authoritative error, so a failure here only costs
    the item-page hint, not the diagnosis.
    """
    if job.get("kind") not in RASTER_TARGET_KINDS:
        return
    target = job.get("target_item_id")
    if not target:
        return
    # A handler that already stamped its own failure (colorize writes a
    # plain-language reason, and its own cancel text) keeps it: this
    # generic stamp used to overwrite it with the raw tool error.
    try:
        current = item_data(conn, target)
    except Exception:
        current = {}
        try:
            conn.rollback()
        except Exception:
            pass
    if current.get("processingState") == "failed" and current.get("processingError"):
        return
    try:
        merge_item_data(
            conn,
            target,
            {
                "processingState": "failed",
                "processingError": (error or "The analysis failed.")[:400],
            },
        )
    except Exception:
        conn.rollback()


def settle_cancelled(conn, job) -> None:
    """Stamp the husk item, then mark the job cancelled.

    In that order: merge_item_data only writes while the job row is
    still running or cancel_requested under this claim. Marking the job
    first made every stamp lose its lease and silently roll back, so a
    cancelled raster job left its pre-created item with no state and
    no explanation.
    """
    stamp_target_failed(
        conn,
        job,
        "This analysis was cancelled before it finished.",
    )
    mark_cancelled(conn, job["id"], job.get("claim_token"))


def settle_failed(conn, job, error: str) -> None:
    """Stamp the husk item, then mark the job failed. Order as above.

    Raster jobs pre-create their target tile_layer item; without the
    stamp a failure leaves that item as a blank husk with no state and
    no explanation.
    """
    stamp_target_failed(conn, job, error)
    finish_job(conn, job["id"], error, job.get("claim_token"))


def wgs84_bbox(tif: Path) -> list[float] | None:
    """[w, s, e, n] of a raster, via GDAL's python bindings."""
    try:
        from osgeo import gdal, osr  # available in the conda env

        gdal.UseExceptions()
        ds = gdal.Open(str(tif))
        gt = ds.GetGeoTransform()
        w, h = ds.RasterXSize, ds.RasterYSize
        corners = [
            (gt[0] + gt[1] * x + gt[2] * y, gt[3] + gt[4] * x + gt[5] * y)
            for x, y in ((0, 0), (0, h), (w, 0), (w, h))
        ]
        src = osr.SpatialReference()
        src.ImportFromWkt(ds.GetProjection())
        dst = osr.SpatialReference()
        dst.ImportFromEPSG(4326)
        dst.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        src.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        tx = osr.CoordinateTransformation(src, dst)
        pts = [tx.TransformPoint(x, y)[:2] for x, y in corners]
        lons = [p[0] for p in pts]
        lats = [p[1] for p in pts]
        return [min(lons), min(lats), max(lons), max(lats)]
    except Exception:  # metadata only; never fail the job over it
        return None


def pdal_bounds_str(box: tuple[float, float, float, float]) -> str:
    """PDAL 2D bounds syntax from a (minx, miny, maxx, maxy) box.

    Takes the box as ONE tuple on purpose: the first Elkins run on
    prod failed with a positional-argument swap at the call site
    (min/max interleaved into PDAL's ([xmin, xmax], [ymin, ymax])
    shape), which silently selected a garbage half-cloud region and
    OOM-killed the chunk. A single box argument makes that mistake
    unrepresentable.
    """
    minx, miny, maxx, maxy = box
    return f"([{minx}, {maxx}], [{miny}, {maxy}])"


def plan_grid_chunks(
    minx: float,
    miny: float,
    maxx: float,
    maxy: float,
    resolution: float,
    cell_budget: int,
    buffer_cells: int,
) -> list[dict]:
    """Split an extent into gridding chunks (#208), pure math.

    Returns a list of {core: (minx, miny, maxx, maxy), buffered: (...)}
    where the cores TILE the extent exactly (no gaps, no overlap) and
    each buffered box is the core grown by `buffer_cells` * resolution
    on every side (clamped to the extent) so edge cells interpolate
    with the same neighborhood the unchunked grid would have used.

    Alignment invariant: every core edge sits at
    minx + k * resolution (resp. miny), so per-chunk rasters gridded
    to these bounds share one global pixel lattice and a VRT over
    the buffer-cropped tiles is an exact, seamless mosaic.

    A single chunk (extent within budget) is returned un-buffered so
    the small case degenerates to exactly the pre-#208 behavior.
    """
    cells_x = max(1, math.ceil((maxx - minx) / resolution))
    cells_y = max(1, math.ceil((maxy - miny) / resolution))
    if cells_x * cells_y <= cell_budget:
        box = (minx, miny, maxx, maxy)
        return [{"core": box, "buffered": box}]
    # Chunk edge in cells such that the BUFFERED tile stays inside
    # the budget: (edge + 2 * buffer)^2 <= budget.
    edge = int(math.isqrt(cell_budget)) - 2 * buffer_cells
    if edge < 256:
        raise RuntimeError(
            "The per-chunk cell budget is too small to grid anything; "
            "raise GRID_CHUNK_CELLS."
        )
    nx = math.ceil(cells_x / edge)
    ny = math.ceil(cells_y / edge)
    # Refuse before building the list: bounds come from item data, and
    # a huge extent planned millions of dicts and OOM-killed the worker
    # before the GRID_MAX_CHUNKS check below the call ever ran.
    if nx * ny > GRID_MAX_CHUNKS:
        raise RuntimeError(
            f"This build would need {nx * ny} gridding passes, over "
            f"this server's limit of {GRID_MAX_CHUNKS}. Pick a coarser "
            "resolution or raise GRID_MAX_CHUNKS."
        )
    buf = buffer_cells * resolution
    chunks: list[dict] = []
    for iy in range(ny):
        for ix in range(nx):
            cx0 = minx + ix * edge * resolution
            cy0 = miny + iy * edge * resolution
            cx1 = min(maxx, minx + (ix + 1) * edge * resolution)
            cy1 = min(maxy, miny + (iy + 1) * edge * resolution)
            if cx1 <= cx0 or cy1 <= cy0:
                continue
            chunks.append(
                {
                    "core": (cx0, cy0, cx1, cy1),
                    "buffered": (
                        max(minx, cx0 - buf),
                        max(miny, cy0 - buf),
                        min(maxx, cx1 + buf),
                        min(maxy, cy1 + buf),
                    ),
                }
            )
    return chunks


# Per-chunk PDAL failure messages that mean "this bbox holds no
# usable points" (irregular flight footprints leave empty corners in
# a rectangular chunk plan). These skip the chunk, which renders as
# nodata, exactly what no data means. Anything else re-raises.
_EMPTY_CHUNK_MARKERS = (
    "no points",
    "without points",
    "0 points",
    "grid width out of range",
    "couldn't get valid grid bounds",
)


def grid_chunked(
    src: Path,
    work: Path,
    name: str,
    resolution: float,
    bounds: list[float],
    ground_only: bool,
    output_type: str,
    conn,
    job_id: str,
    prog_from: int,
    prog_to: int,
    nodata: float | None = None,
) -> Path:
    """Grid a COPC into one seamless surface, chunking as needed (#208).

    Chunks the extent per plan_grid_chunks, grids each chunk with a
    PDAL pipeline that reads ONLY that bbox from the spatially
    indexed COPC (readers.copc bounds), crops the interpolation
    buffer off, and mosaics the tiles with gdalbuildvrt. Returns a
    GTiff for the single-chunk case or a VRT otherwise; every
    downstream consumer (gdaldem, gdalwarp, gdal_translate,
    gdal_calc) reads either transparently, and running the
    neighbor-dependent op on the VRT rather than per tile is what
    keeps the combined result seamless.

    Bounds are always explicit (from the cloud's header) so multiple
    grids over the same cloud (heightmap's DSM + DTM) share one
    pixel lattice regardless of which points each filter keeps.
    """
    minx, miny = float(bounds[0]), float(bounds[1])
    maxx, maxy = float(bounds[3]), float(bounds[4])
    chunks = plan_grid_chunks(
        minx, miny, maxx, maxy, resolution,
        GRID_CHUNK_CELLS, GRID_CHUNK_BUFFER_CELLS,
    )
    if len(chunks) > GRID_MAX_CHUNKS:
        raise RuntimeError(
            f"This build would need {len(chunks)} gridding passes, over "
            f"this server's limit of {GRID_MAX_CHUNKS}. Pick a coarser "
            "resolution or raise GRID_MAX_CHUNKS."
        )
    if len(chunks) > 1:
        log(f"  gridding {name} in {len(chunks)} chunks (#208)")

    t_grid0 = time.time()
    tiles: list[Path] = []
    span = max(1, prog_to - prog_from)
    for i, ch in enumerate(chunks):
        lo = prog_from + (span * i) // len(chunks)
        hi = prog_from + (span * (i + 1)) // len(chunks)
        raw = work / f"{name}-chunk-{i:04d}-raw.tif"
        stages: list[dict] = [
            {
                "type": "readers.copc",
                "filename": str(src),
                "bounds": pdal_bounds_str(ch["buffered"]),
            }
        ]
        if ground_only:
            stages.append(
                {"type": "filters.range", "limits": "Classification[2:2]"}
            )
        writer: dict = {
            "type": "writers.gdal",
            "filename": str(raw),
            "resolution": resolution,
            "output_type": output_type,
            "window_size": 3,
            "bounds": pdal_bounds_str(ch["buffered"]),
            "gdaldriver": "GTiff",
            "gdalopts": "COMPRESS=DEFLATE,TILED=YES,BIGTIFF=IF_SAFER",
        }
        if nodata is not None:
            writer["nodata"] = nodata
        stages.append(writer)
        pipeline = work / f"{name}-chunk-{i:04d}.json"
        pipeline.write_text(json.dumps({"pipeline": stages}))
        try:
            # --stream is load-bearing: `pdal pipeline` does NOT
            # auto-stream, and standard mode materializes the whole
            # chunk's point view (measured on prod: a dense chunk
            # OOMs the 2.5 GiB worker cgroup, while the identical
            # pipeline streams at ~635 MB). Every stage here is
            # streamable because writers.gdal has explicit bounds.
            run_long(
                ["pdal", "pipeline", "--stream", str(pipeline)], work,
                conn, job_id, ANALYSIS_TIMEOUT_SEC, lo, hi,
            )
        except JobCancelled:
            raise
        except RuntimeError as err:
            low = str(err).lower()
            if len(chunks) > 1 and any(
                marker in low for marker in _EMPTY_CHUNK_MARKERS
            ):
                # No usable points in this bbox: the area IS nodata.
                log(f"  chunk {i + 1}/{len(chunks)} empty, skipped")
                continue
            raise
        if ch["buffered"] == ch["core"]:
            tiles.append(raw)
        else:
            # Crop the interpolation buffer so tiles abut exactly.
            cx0, cy0, cx1, cy1 = ch["core"]
            tile = work / f"{name}-chunk-{i:04d}.tif"
            run(
                [
                    "gdal_translate",
                    "-projwin",
                    str(cx0), str(cy1), str(cx1), str(cy0),
                    "-co", "COMPRESS=DEFLATE",
                    "-co", "TILED=YES",
                    str(raw),
                    str(tile),
                ],
                work,
                conn,
                job_id,
            )
            raw.unlink(missing_ok=True)
            tiles.append(tile)

    if len(tiles) == 0:
        raise RuntimeError(
            "Gridding produced no output: no chunk contained usable "
            "points."
        )
    # Baseline timing (#205 rule): one structured line per gridding
    # pass so operators can re-fit the GRID_* cost coefficients.
    cells = math.ceil((maxx - minx) / resolution) * math.ceil(
        (maxy - miny) / resolution
    )
    log(
        "GRID_STATS "
        f"name={name} cells={cells} chunks={len(chunks)} "
        f"tiles={len(tiles)} grid_secs={int(time.time() - t_grid0)}"
    )
    if len(tiles) == 1 and len(chunks) == 1:
        return tiles[0]
    vrt = work / f"{name}.vrt"
    # -te pins the VRT to the planned extent (the union of the chunk
    # cores, which tile it exactly). A skipped empty chunk at an edge
    # otherwise shrinks one surface and not the other, and gdal_calc
    # then refuses heightmap's DSM and DTM as different sizes.
    ex0 = min(c["core"][0] for c in chunks)
    ey0 = min(c["core"][1] for c in chunks)
    ex1 = max(c["core"][2] for c in chunks)
    ey1 = max(c["core"][3] for c in chunks)
    run(
        ["gdalbuildvrt", "-te", str(ex0), str(ey0), str(ex1), str(ey1), str(vrt)]
        + [str(t) for t in tiles],
        work,
        conn,
        job_id,
    )
    return vrt


def do_hillshade(conn, s3, job) -> None:
    params = job["params"] or {}
    mode = params.get("mode", "dtm")
    resolution = float(params.get("resolution", 1.0))
    azimuth = float(params.get("azimuth", 315))
    altitude = float(params.get("altitude", 45))
    if not (0.25 <= resolution <= 50):
        raise RuntimeError("Resolution must be between 0.25 and 50 meters.")

    source, source_org = item_source(conn, job["source_item_id"])
    source_key = pinned_source_key(source, POINT_CLOUD_KIND, "storageKey", org_id=source_org)
    if not source_key:
        raise RuntimeError("Source point cloud has no uploaded file.")

    work = SCRATCH / f"job-{job['id']}"
    work.mkdir(parents=True, exist_ok=True)
    try:
        src = work / "source.copc.laz"
        log(f"  downloading {source_key}")
        transfer_file(s3, "download", source_key, src, job["id"])
        set_progress(conn, job["id"], 15)

        # #208: chunked gridding replaced the single-raster cell cap,
        # so any extent builds at full resolution with bounded
        # memory; the API refuses over-TIME jobs up front via the
        # grid estimate. Legacy items without stamped bounds get
        # them from the COPC header (header-only read, no point
        # pass). The hillshade itself runs on the combined surface
        # (VRT), never per chunk: shading stitched per-tile
        # hillshades would leave seams at every tile edge.
        bounds = metric_cloud_bounds(source, src, conn, job["id"])
        dem = grid_chunked(
            src, work, "dem", resolution, bounds,
            ground_only=(mode == "dtm"), output_type="idw",
            conn=conn, job_id=job["id"], prog_from=15, prog_to=60,
        )
        set_progress(conn, job["id"], 60)

        hs = work / "hillshade.tif"
        run(
            [
                "gdaldem",
                "hillshade",
                str(dem),
                str(hs),
                "-az",
                str(azimuth),
                "-alt",
                str(altitude),
                "-compute_edges",
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 75)

        cog = work / "hillshade.cog.tif"
        run(
            [
                "gdal_translate",
                str(hs),
                str(cog),
                "-of",
                "COG",
                "-co",
                "COMPRESS=DEFLATE",
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 85)

        key = storage_key("item-tile-layer", job["org_id"])
        size = cog.stat().st_size
        log(f"  uploading {size} bytes to {key}")
        transfer_file(
            s3, "upload", key, cog, job["id"],
            ExtraArgs={"ContentType": "image/tiff"},
        )
        ledger_record(conn, key, job["org_id"], "item-tile-layer", size, job.get("target_item_id"))
        set_progress(conn, job["id"], 95)

        # Stamp the pre-created tile_layer item into the cog-ready
        # state; the pyramid worker takes it from here. Field shape
        # mirrors what the tile-layer conversion pipeline writes.
        bbox = wgs84_bbox(cog)
        # Web-mercator zoom whose pixel size best matches the DEM
        # resolution; the pyramid worker tiles up to this level.
        max_zoom = max(
            0, min(19, math.ceil(math.log2(156543.03 / resolution)))
        )
        source_title_res = f"{resolution:g}m"
        data = {
            "version": 1,
            "format": "cog",
            "kind": "raster",
            "storageKey": key,
            "storageUrl": f"/api/portal/storage/private/{key}",
            "fileName": f"hillshade-{mode}-{source_title_res}.tif",
            "sizeBytes": size,
            "uploadedAt": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
            "originalFormat": "cog",
            "cogStorageKey": key,
            "cogStorageUrl": f"/api/portal/storage/private/{key}",
            "cogSizeBytes": size,
            "processingState": "cog-ready",
            "tileType": "png",
            "maxZoom": max_zoom,
            "minZoom": 0,
            "tileUrl": f"cog:///api/portal/tile-layer/{job['target_item_id']}/file",
        }
        if bbox:
            data["bbox"] = bbox
            data["centerLng"] = (bbox[0] + bbox[2]) / 2
            data["centerLat"] = (bbox[1] + bbox[3]) / 2
            data["centerZoom"] = max(0, max_zoom - 3)
        # Patch, not replace: every key in `data` is worker-owned;
        # anything the API added to the item while the job ran
        # survives the merge (see merge_item_data).
        merge_item_data(conn, job["target_item_id"], data)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def do_elevation(conn, s3, job) -> None:
    """Bare-earth elevation surface for 3D terrain (#186).

    COPC -> ground-only IDW grid (same streamable chain as the
    hillshade DTM step) -> single-band COG on the GoogleMaps tiling
    scheme in EPSG:3857, which is exactly what the browser's COG
    protocol needs to drive MapLibre's raster-dem terrain directly.
    No tile pyramid bake: the COG's internal overviews ARE the
    pyramid, and PNG re-encoding would destroy the float elevation
    values, so the item is stamped 'ready' and the pyramid worker
    never claims it.
    """
    params = job["params"] or {}
    resolution = float(params.get("resolution", 1.0))
    if not (0.25 <= resolution <= 50):
        raise RuntimeError("Resolution must be between 0.25 and 50 meters.")

    source, source_org = item_source(conn, job["source_item_id"])
    source_key = pinned_source_key(source, POINT_CLOUD_KIND, "storageKey", org_id=source_org)
    if not source_key:
        raise RuntimeError("Source point cloud has no uploaded file.")

    work = SCRATCH / f"job-{job['id']}"
    work.mkdir(parents=True, exist_ok=True)
    try:
        src = work / "source.copc.laz"
        log(f"  downloading {source_key}")
        transfer_file(s3, "download", source_key, src, job["id"])
        set_progress(conn, job["id"], 15)

        # #208: chunked gridding; see do_hillshade for the rationale.
        # The gdalwarp COG step below reads the VRT block-by-block,
        # so the full-extent DEM never materializes uncompressed.
        bounds = metric_cloud_bounds(source, src, conn, job["id"])
        dem = grid_chunked(
            src, work, "dem", resolution, bounds,
            ground_only=True, output_type="idw",
            conn=conn, job_id=job["id"], prog_from=15, prog_to=60,
        )
        set_progress(conn, job["id"], 60)

        # DEM COG recipe from the browser COG protocol's docs: the
        # GoogleMapsCompatible tiling scheme forces EPSG:3857 output
        # aligned to the web tile grid with 256px blocks, bilinear
        # for the base resample, NEAREST for overviews (interpolating
        # across the nodata edge would invent phantom elevations).
        cog = work / "elevation.cog.tif"
        run(
            [
                "gdalwarp",
                str(dem),
                str(cog),
                "-of",
                "COG",
                "-co",
                "BLOCKSIZE=256",
                "-co",
                "TILING_SCHEME=GoogleMapsCompatible",
                "-co",
                "COMPRESS=DEFLATE",
                "-co",
                "RESAMPLING=BILINEAR",
                "-co",
                "OVERVIEW_RESAMPLING=NEAREST",
                "-co",
                "ADD_ALPHA=NO",
                "-dstnodata",
                "NaN",
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 85)

        key = storage_key("item-tile-layer", job["org_id"])
        size = cog.stat().st_size
        log(f"  uploading {size} bytes to {key}")
        transfer_file(
            s3, "upload", key, cog, job["id"],
            ExtraArgs={"ContentType": "image/tiff"},
        )
        ledger_record(conn, key, job["org_id"], "item-tile-layer", size, job.get("target_item_id"))
        set_progress(conn, job["id"], 95)

        bbox = wgs84_bbox(cog)
        max_zoom = max(
            0, min(19, math.ceil(math.log2(156543.03 / resolution)))
        )
        data = {
            "version": 1,
            "format": "cog",
            "kind": "raster",
            # Marks this layer as a ground-elevation surface usable
            # as 3D terrain. Consumers append #dem to the tile URL.
            "dem": True,
            "storageKey": key,
            "storageUrl": f"/api/portal/storage/private/{key}",
            "fileName": f"elevation-{resolution:g}m.tif",
            "sizeBytes": size,
            "uploadedAt": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
            "originalFormat": "cog",
            "cogStorageKey": key,
            "cogStorageUrl": f"/api/portal/storage/private/{key}",
            "cogSizeBytes": size,
            # 'ready' (not 'cog-ready') so the pyramid worker never
            # claims it; the COG serves as-is through /file.cog.
            "processingState": "ready",
            "maxZoom": max_zoom,
            "minZoom": 0,
            "tileUrl": f"cog:///api/portal/tile-layer/{job['target_item_id']}/file.cog",
        }
        if bbox:
            data["bbox"] = bbox
            data["centerLng"] = (bbox[0] + bbox[2]) / 2
            data["centerLat"] = (bbox[1] + bbox[3]) / 2
            data["centerZoom"] = max(0, max_zoom - 3)
        # Patch, not replace: every key in `data` is worker-owned;
        # anything the API added to the item while the job ran
        # survives the merge (see merge_item_data).
        merge_item_data(conn, job["target_item_id"], data)
        # #211: the source cloud now has a matching DEM; record it
        # so maps offer this terrain when the cloud (or anything
        # derived from it) joins a map. A newer elevation job just
        # re-stamps, freshest ground truth wins.
        merge_item_data(
            conn,
            job["source_item_id"],
            {"preferredElevationItemId": job["target_item_id"]},
        )
    finally:
        shutil.rmtree(work, ignore_errors=True)


def do_viewshed(conn, s3, job) -> None:
    """Visibility from a spot, on an elevation COG.

    Crop the DEM to the look-distance window (viewshed cost scales
    with cells, and the answer outside the window is 'not visible'
    by definition), run gdal_viewshed, then color the binary result
    into a transparent-or-green RGBA COG and hand it to the proven
    cog->pmtiles pyramid path, exactly like hillshade.
    """
    params = job["params"] or {}
    lng = float(params["lng"])
    lat = float(params["lat"])
    height_m = float(params.get("heightM", 2))
    max_dist = float(params.get("maxDistanceM", 1600))
    if not (0.5 <= height_m <= 100):
        raise RuntimeError("Height must be between 0.5 and 100 meters.")
    if not (100 <= max_dist <= 20000):
        raise RuntimeError(
            "Look distance must be between 100 and 20000 meters."
        )

    source, source_org = item_source(conn, job["source_item_id"])
    source_key = pinned_source_key(
        source, TILE_LAYER_KIND, "cogStorageKey", "storageKey", org_id=source_org
    )
    if not source_key:
        raise RuntimeError("The elevation layer has no file.")

    # Observer in the DEM's CRS (web mercator; the elevation job
    # always produces GoogleMapsCompatible EPSG:3857).
    r_earth = 6378137.0
    ox = math.radians(lng) * r_earth
    oy = r_earth * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))

    work = SCRATCH / f"job-{job['id']}"
    work.mkdir(parents=True, exist_ok=True)
    try:
        src = work / "elevation.tif"
        log(f"  downloading {source_key}")
        transfer_file(s3, "download", source_key, src, job["id"])
        set_progress(conn, job["id"], 15)

        from osgeo import gdal

        gdal.UseExceptions()
        ds = gdal.Open(str(src))
        gt = ds.GetGeoTransform()
        res = abs(gt[1])
        raster_w, raster_h = ds.RasterXSize, ds.RasterYSize
        x_min = gt[0]
        y_max = gt[3]
        x_max = x_min + gt[1] * raster_w
        y_min = y_max + gt[5] * raster_h
        ds = None

        # Web mercator units are 1/cos(lat) ground meters. The look
        # distance is in ground meters, so in raster units it is longer;
        # passed as is, a 1600 m viewshed at 39 N reached about 1243 m.
        map_dist = max_dist * mercator_units_per_meter(lat)
        radius_px = map_dist / res
        if (2 * radius_px) ** 2 > VIEWSHED_MAX_CELLS:
            raise RuntimeError(
                "That distance is too far for this server at this "
                "layer's detail. Try a shorter distance."
            )
        if not (x_min <= ox <= x_max and y_min <= oy <= y_max):
            raise RuntimeError(
                "Pick a spot inside the elevation layer's area."
            )

        # Window = observer +- distance, clipped to the raster. The
        # small margin keeps the observer's own cell interior.
        margin = map_dist * 0.02 + res * 2
        w_ulx = max(x_min, ox - map_dist - margin)
        w_uly = min(y_max, oy + map_dist + margin)
        w_lrx = min(x_max, ox + map_dist + margin)
        w_lry = max(y_min, oy - map_dist - margin)
        crop = work / "crop.tif"
        run(
            [
                "gdal_translate",
                str(src),
                str(crop),
                "-projwin",
                str(w_ulx),
                str(w_uly),
                str(w_lrx),
                str(w_lry),
                "-co",
                "COMPRESS=DEFLATE",
                "-co",
                "TILED=YES",
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 35)

        vis = work / "visibility.tif"
        run(
            [
                "gdal_viewshed",
                "-b",
                "1",
                "-ox",
                str(ox),
                "-oy",
                str(oy),
                "-oz",
                str(height_m),
                "-md",
                str(map_dist),
                str(crop),
                str(vis),
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 70)

        # Binary 0/255 -> RGBA: hidden ground fully transparent,
        # visible ground a readable green. The nv line keeps nodata
        # (outside the DEM's coverage) transparent too.
        colors = work / "colors.txt"
        colors.write_text("nv 0 0 0 0\n0 0 0 0 0\n255 46 160 67 200\n")
        rgba = work / "rgba.tif"
        run(
            [
                "gdaldem",
                "color-relief",
                str(vis),
                str(colors),
                str(rgba),
                "-alpha",
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 80)

        cog = work / "visibility.cog.tif"
        run(
            [
                "gdal_translate",
                str(rgba),
                str(cog),
                "-of",
                "COG",
                "-co",
                "COMPRESS=DEFLATE",
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 88)

        key = storage_key("item-tile-layer", job["org_id"])
        size = cog.stat().st_size
        log(f"  uploading {size} bytes to {key}")
        transfer_file(
            s3, "upload", key, cog, job["id"],
            ExtraArgs={"ContentType": "image/tiff"},
        )
        ledger_record(conn, key, job["org_id"], "item-tile-layer", size, job.get("target_item_id"))
        set_progress(conn, job["id"], 95)

        bbox = wgs84_bbox(cog)
        max_zoom = max(0, min(19, math.ceil(math.log2(156543.03 / res))))
        data = {
            "version": 1,
            "format": "cog",
            "kind": "raster",
            "storageKey": key,
            "storageUrl": f"/api/portal/storage/private/{key}",
            "fileName": "visibility.tif",
            "sizeBytes": size,
            "uploadedAt": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
            "originalFormat": "cog",
            "cogStorageKey": key,
            "cogStorageUrl": f"/api/portal/storage/private/{key}",
            "cogSizeBytes": size,
            "processingState": "cog-ready",
            "tileType": "png",
            "maxZoom": max_zoom,
            "minZoom": 0,
            "tileUrl": f"cog:///api/portal/tile-layer/{job['target_item_id']}/file",
        }
        if bbox:
            data["bbox"] = bbox
            data["centerLng"] = (bbox[0] + bbox[2]) / 2
            data["centerLat"] = (bbox[1] + bbox[3]) / 2
            data["centerZoom"] = max(0, max_zoom - 3)
        # Patch, not replace: every key in `data` is worker-owned;
        # anything the API added to the item while the job ran
        # survives the merge (see merge_item_data).
        merge_item_data(conn, job["target_item_id"], data)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def add_feet_field(feature: dict) -> dict:
    """Add elevation_ft next to elevation_m on one feature's
    properties, in place. Tolerates missing/odd properties (a null
    elevation from a nodata edge) rather than failing a whole job
    over one line."""
    props = feature.setdefault("properties", {})
    ele = props.get("elevation_m")
    if isinstance(ele, (int, float)) and not isinstance(ele, bool):
        props["elevation_ft"] = round(ele * 3.28084, 1)
    return feature


def stream_contours_with_feet(seq_path: Path, out_path: Path) -> int:
    """GeoJSONSeq (one feature per line, as ogr2ogr -f GeoJSONSeq
    writes it) -> spec-shaped GeoJSON FeatureCollection with the
    feet field added, holding ONE feature in memory at a time.

    This replaces a json.loads of the whole artifact: a county's
    contour set is hundreds of MB of GeoJSON, and parsing it whole
    ballooned to several GB of python objects on an 8GB box that is
    usually also running a grid job. Line-delimited input makes the
    lean path trivial (each line is a complete Feature document),
    which is why the ogr2ogr step now emits GeoJSONSeq instead of a
    FeatureCollection. Returns the feature count, which the bridge
    passes to the import pipeline for its progress math.
    """
    count = 0
    with seq_path.open("r", encoding="utf-8") as src, \
            out_path.open("w", encoding="utf-8") as dst:
        dst.write('{"type":"FeatureCollection","features":[\n')
        for line in src:
            # GDAL writes RS-delimited sequences (RFC 8142) when
            # asked; tolerate the 0x1e prefix so a driver-default
            # change cannot silently corrupt the first parse.
            text = line.strip().lstrip("\x1e").strip()
            if not text:
                continue
            feature = add_feet_field(json.loads(text))
            if count:
                dst.write(",\n")
            dst.write(json.dumps(feature))
            count += 1
        dst.write("\n]}\n")
    return count


CONTOUR_TILE_PX = 2048


def raster_size(path: Path) -> tuple[int, int, tuple[float, ...]]:
    """(width, height, geotransform) via GDAL's python bindings."""
    from osgeo import gdal  # available in the conda env

    gdal.UseExceptions()
    ds = gdal.Open(str(path))
    return ds.RasterXSize, ds.RasterYSize, ds.GetGeoTransform()


def window_clip_box(
    gt, width: int, height: int, xoff: int, yoff: int, tile: int = CONTOUR_TILE_PX
) -> tuple[float, float, float, float]:
    """Map-unit box (xmin, ymin, xmax, ymax) a window owns.

    Neighbouring windows share one row and column of pixels. Within
    that shared pixel gdal_contour only has real values up to the pixel
    centre; beyond it each window just extends its border flat. So the
    cut is made at the shared pixel's centre, which keeps the real
    half-cell of the earlier window and drops the extrapolated stub of
    the later one. The raster's own outer edges are kept as they are."""
    x0 = xoff + 0.5 if xoff > 0 else 0
    y0 = yoff + 0.5 if yoff > 0 else 0
    x1 = xoff + tile + 0.5 if xoff + tile < width else width
    y1 = yoff + tile + 0.5 if yoff + tile < height else height
    xs = [gt[0] + gt[1] * x0, gt[0] + gt[1] * x1]
    ys = [gt[3] + gt[5] * y0, gt[3] + gt[5] * y1]
    return min(xs), min(ys), max(xs), max(ys)


def contour_windows(
    width: int, height: int, tile: int = CONTOUR_TILE_PX
) -> list[tuple[int, int, int, int]]:
    """(xoff, yoff, w, h) windows covering a raster for contouring.

    Each window reaches one pixel into its right and lower neighbour so
    the lines of neighbouring windows meet at the shared edge. A raster
    no larger than one tile comes back as a single window."""
    out = []
    for yoff in range(0, height, tile):
        for xoff in range(0, width, tile):
            w = min(tile + 1, width - xoff)
            h = min(tile + 1, height - yoff)
            if w >= 2 and h >= 2:
                out.append((xoff, yoff, w, h))
    return out or [(0, 0, max(width, 1), max(height, 1))]


def do_contours(conn, s3, job):
    """Contour lines from an elevation COG: the GDAL half.

    gdal_contour draws the lines in the DEM's CRS; ogr2ogr
    reprojects to WGS84 and emits line-delimited GeoJSONSeq; a
    streaming post-pass adds a feet field (so popups read naturally
    for imperial users) while assembling the final spec-shaped
    FeatureCollection one feature at a time. The GeoJSON then goes
    to MinIO and the job flips to the 'ingest' state, where the
    API-side analysis bridge stages it into the EXISTING async
    import pipeline (engine writes stay in TypeScript). This
    handler therefore returns "handoff" so the main loop does not
    mark the job done.
    """
    params = job["params"] or {}
    interval = float(params.get("intervalM", 3.048))
    if not (0.5 <= interval <= 500):
        raise RuntimeError(
            "The height between lines must be between 0.5 and 500 meters."
        )

    source, source_org = item_source(conn, job["source_item_id"])
    source_key = pinned_source_key(
        source, TILE_LAYER_KIND, "cogStorageKey", "storageKey", org_id=source_org
    )
    if not source_key:
        raise RuntimeError("The elevation layer has no file.")

    work = SCRATCH / f"job-{job['id']}"
    work.mkdir(parents=True, exist_ok=True)
    try:
        src = work / "elevation.tif"
        log(f"  downloading {source_key}")
        transfer_file(s3, "download", source_key, src, job["id"])
        set_progress(conn, job["id"], 15)

        # A county-sized DEM held whole made gdal_contour grow past the
        # worker's memory limit and get killed. Contour it in windows
        # instead: each window is cut out, contoured and reprojected on
        # its own, and the line-delimited results are joined. Windows
        # share one row and column of pixels, so lines meet exactly at
        # the seams (they end there rather than running on as one
        # feature, which is fine for display and for the level field).
        seq = work / "contours-wgs84.geojsonl"
        width, height, gt = raster_size(src)
        windows = contour_windows(width, height)
        # Smaller blocks cache so a window never competes with the
        # lines it is building for the worker's memory.
        gdal_env = {"GDAL_CACHEMAX": "256"}
        total = len(windows)
        with seq.open("wb") as joined:
            for n, (xoff, yoff, w, h) in enumerate(windows):
                piece = src
                if total > 1:
                    piece = work / f"dem-part-{n}.tif"
                    run(
                        [
                            "gdal_translate", "-q", "-srcwin",
                            str(xoff), str(yoff), str(w), str(h),
                            str(src), str(piece),
                        ],
                        work, conn, job["id"], env=gdal_env,
                    )
                raw = work / f"contours-raw-{n}.gpkg"
                run(
                    [
                        "gdal_contour", "-q", "-b", "1",
                        "-a", "elevation_m", "-i", str(interval),
                        "-f", "GPKG", str(piece), str(raw),
                    ],
                    work, conn, job["id"], env=gdal_env,
                )
                if piece != src:
                    piece.unlink(missing_ok=True)
                # gdal_contour writes a GeoPackage, not GeoJSON: ogr2ogr
                # loads a whole GeoJSON file into memory before it
                # writes a line, and one dense window of contour lines
                # pushed it past the container limit and got it killed.
                # A GeoPackage is read feature by feature.
                #
                # Reproject to WGS84 AND switch to line-delimited
                # GeoJSONSeq in one pass: the feet post-pass streams it
                # line by line (see stream_contours_with_feet). The
                # .geojsonl extension keeps GDAL's default newline
                # (not RS) record separator.
                part_seq = work / f"contours-part-{n}.geojsonl"
                # -select drops gdal_contour's per-window ID counter;
                # -clipsrc keeps each window to its own tile so the
                # one-pixel overlap is not drawn twice.
                ogr_cmd = [
                    "ogr2ogr", "-f", "GeoJSONSeq", "-select", "elevation_m",
                    # A clipped line can come back as a multi-line; the
                    # layer holds single lines.
                    "-explodecollections",
                    "-t_srs", "EPSG:4326",
                ]
                if total > 1:
                    box = window_clip_box(gt, width, height, xoff, yoff)
                    ogr_cmd += ["-clipsrc", *(repr(float(v)) for v in box)]
                run(
                    ogr_cmd + [str(part_seq), str(raw)],
                    work, conn, job["id"], env=gdal_env,
                )
                # The native-CRS original is dead weight from here.
                raw.unlink(missing_ok=True)
                with part_seq.open("rb") as part:
                    shutil.copyfileobj(part, joined)
                part_seq.unlink(missing_ok=True)
                set_progress(conn, job["id"], 15 + int(50 * (n + 1) / total))
        set_progress(conn, job["id"], 65)

        # Streaming feet-field pass; the artifact the bridge ingests
        # stays a plain spec-shaped FeatureCollection.
        wgs = work / "contours.geojson"
        count = stream_contours_with_feet(seq, wgs)
        if count == 0:
            raise RuntimeError(
                "No contour lines came out. The elevation layer may "
                "be flat at this line spacing; try a smaller height "
                "between lines."
            )
        seq.unlink(missing_ok=True)
        set_progress(conn, job["id"], 72)

        key = storage_key("analysis-artifact", job["org_id"], ".geojson")
        size = wgs.stat().st_size
        log(f"  uploading {size} bytes ({count} lines) to {key}")
        transfer_file(
            s3, "upload", key, wgs, job["id"],
            ExtraArgs={"ContentType": "application/geo+json"},
        )
        ledger_record(conn, key, job["org_id"], "analysis-artifact", size, job.get("target_item_id"))

        # Hand off to the API-side bridge: merge the artifact key
        # into params and flip the state. The bridge stages the
        # file, enqueues the import job, and closes this job out.
        new_params = dict(params)
        new_params["artifactKey"] = key
        new_params["featureCount"] = count
        # Conditional on 'running' so a cancel that lands between
        # our last beat and this handoff wins: without the guard the
        # flip would overwrite cancel_requested and the import would
        # run a job the user already stopped. The token is cleared
        # here because the API bridge owns the row from 'ingest' on
        # and does not present one.
        with conn.cursor() as cur:
            token = job.get("claim_token")
            if token:
                present_lease(cur, token)
            cur.execute(
                """
                UPDATE analysis_job
                SET state = 'ingest', params = %s, progress = 80,
                    claim_token = NULL
                WHERE id = %s AND state = 'running'
                  AND claim_token = %s::uuid
                """,
                (json.dumps(new_params), job["id"], token),
            )
            flipped = cur.rowcount
        conn.commit()
        if flipped == 0:
            # The artifact is orphaned now; drop it before unwinding
            # as a cancel (best effort, artifacts are small).
            try:
                s3.delete_object(Bucket=BUCKET, Key=key)
                ledger_deleted(conn, key, job["org_id"])
            except Exception:
                pass
            raise JobCancelled()
        return "handoff"
    finally:
        shutil.rmtree(work, ignore_errors=True)


def compute_zonal_stats_arrays(values, fids, wanted):
    """Pure zonal summary from parallel value / fid arrays.

    `values` and `fids` are flat 1-D sequences of the same length.
    Pixels with fid <= 0 or non-finite values are skipped. Returns
    {fid: {stat: number}} for each positive fid that had at least
    one valid pixel.
    """
    import numpy as np

    values = np.asarray(values, dtype=np.float64).ravel()
    fids = np.asarray(fids, dtype=np.int32).ravel()
    if values.shape != fids.shape:
        raise ValueError("values and fids must have the same length")
    mask = (fids > 0) & np.isfinite(values)
    if not np.any(mask):
        return {}
    values = values[mask]
    fids = fids[mask]
    out = {}
    for fid in np.unique(fids):
        cell = values[fids == fid]
        if cell.size == 0:
            continue
        row = {}
        if "count" in wanted:
            row["count"] = int(cell.size)
        if "mean" in wanted:
            row["mean"] = float(cell.mean())
        if "min" in wanted:
            row["min"] = float(cell.min())
        if "max" in wanted:
            row["max"] = float(cell.max())
        if "sum" in wanted:
            row["sum"] = float(cell.sum())
        out[int(fid)] = row
    return out


def do_zonal_stats(conn, s3, job):
    """Zonal statistics: raster COG summarized inside polygon zones.

    The API stages zone GeoJSON (with `_zonal_fid`) to MinIO. This
    handler burns those FIDs into a mask matching the raster grid,
    computes mean/min/max/sum/count per zone with numpy, writes a
    FeatureCollection, and hands off to the analysis bridge the
    same way contours does.
    """
    from osgeo import gdal, ogr

    gdal.UseExceptions()
    params = job["params"] or {}
    band_i = int(params.get("band", 1))
    wanted = params.get("stats") or ["mean", "min", "max", "sum", "count"]
    wanted = [s for s in wanted if s in ("mean", "min", "max", "sum", "count")]
    if "count" not in wanted:
        wanted.append("count")
    zones_key = params.get("zonesKey")
    if not zones_key:
        raise RuntimeError("The zone features were not staged for this job.")
    # Staged by the API under the org of the caller who queued the job.
    require_job_key(zones_key, job["org_id"], "item-file", "The zone features")

    source, source_org = item_source(conn, job["source_item_id"])
    source_key = pinned_source_key(
        source, TILE_LAYER_KIND, "cogStorageKey", "storageKey", org_id=source_org
    )
    if not source_key:
        raise RuntimeError("The raster layer has no file.")

    work = SCRATCH / f"job-{job['id']}"
    work.mkdir(parents=True, exist_ok=True)
    try:
        raster_path = work / "raster.tif"
        zones_path = work / "zones.geojson"
        log(f"  downloading raster {source_key}")
        transfer_file(s3, "download", source_key, raster_path, job["id"])
        log(f"  downloading zones {zones_key}")
        transfer_file(s3, "download", zones_key, zones_path, job["id"])
        set_progress(conn, job["id"], 20)

        zones_doc = json.loads(zones_path.read_text())
        zone_features = zones_doc.get("features") or []
        if not zone_features:
            raise RuntimeError("The zone layer has no features to summarize.")

        ds = gdal.Open(str(raster_path))
        if ds is None:
            raise RuntimeError("Could not open the raster file.")
        if band_i < 1 or band_i > ds.RasterCount:
            raise RuntimeError(
                f"Band {band_i} is not on this raster (it has {ds.RasterCount})."
            )
        if zonal_too_large(ds.RasterXSize, ds.RasterYSize):
            raise RuntimeError(
                "This raster is too large for zonal statistics on this server "
                f"({ds.RasterXSize} x {ds.RasterYSize} cells). Use a smaller "
                "or coarser raster."
            )
        band = ds.GetRasterBand(band_i)
        values = band.ReadAsArray().astype("float64")
        nodata = band.GetNoDataValue()
        if nodata is not None:
            import numpy as np

            values = values.copy()
            values[values == float(nodata)] = np.nan

        # Reproject zones into the raster CRS so RasterizeLayer
        # lines up with the value grid (zones arrive as WGS84).
        zones_native = work / "zones-native.geojson"
        raster_wkt = ds.GetProjection() or None
        if raster_wkt:
            run(
                [
                    "ogr2ogr",
                    "-f",
                    "GeoJSON",
                    "-t_srs",
                    raster_wkt,
                    str(zones_native),
                    str(zones_path),
                ],
                work,
                conn,
                job["id"],
            )
        else:
            shutil.copyfile(zones_path, zones_native)

        # Burn zone FIDs into a matching int32 mask.
        mem_drv = gdal.GetDriverByName("MEM")
        mask_ds = mem_drv.Create("", ds.RasterXSize, ds.RasterYSize, 1, gdal.GDT_Int32)
        mask_ds.SetGeoTransform(ds.GetGeoTransform())
        mask_ds.SetProjection(ds.GetProjection())
        mask_band = mask_ds.GetRasterBand(1)
        mask_band.Fill(0)

        zones_ds = ogr.Open(str(zones_native))
        if zones_ds is None:
            raise RuntimeError("Could not open the staged zone features.")
        layer = zones_ds.GetLayer(0)

        burn = gdal.RasterizeLayer(
            mask_ds,
            [1],
            layer,
            options=["ATTRIBUTE=_zonal_fid", "ALL_TOUCHED=TRUE"],
        )
        if burn != 0:
            raise RuntimeError("Could not rasterize the zone polygons onto the grid.")
        fids = mask_band.ReadAsArray()
        set_progress(conn, job["id"], 55)

        stats_by_fid = compute_zonal_stats_arrays(values, fids, wanted)
        if not stats_by_fid:
            raise RuntimeError(
                "No zone overlapped the raster. Check that the zones "
                "and the raster cover the same place."
            )

        out_features = []
        for feat in zone_features:
            props = dict(feat.get("properties") or {})
            fid = props.get("_zonal_fid")
            try:
                fid_i = int(fid)
            except (TypeError, ValueError):
                continue
            row = stats_by_fid.get(fid_i)
            if not row:
                continue
            out_props = {"zone_fid": fid_i}
            for s in wanted:
                if s in row:
                    out_props[f"zonal_{s}"] = row[s]
            # Keep a short original attribute for context when present.
            for keep in ("name", "label", "id", "title"):
                if keep in props and props[keep] is not None:
                    out_props[keep] = props[keep]
                    break
            out_features.append(
                {
                    "type": "Feature",
                    "properties": out_props,
                    "geometry": feat.get("geometry"),
                }
            )

        if not out_features:
            raise RuntimeError(
                "No zone overlapped the raster. Check that the zones "
                "and the raster cover the same place."
            )

        out_path = work / "zonal-stats.geojson"
        out_path.write_text(
            json.dumps(
                {"type": "FeatureCollection", "features": out_features},
                separators=(",", ":"),
            )
        )
        set_progress(conn, job["id"], 72)

        key = storage_key("analysis-artifact", job["org_id"], ".geojson")
        size = out_path.stat().st_size
        log(f"  uploading {size} bytes ({len(out_features)} zones) to {key}")
        transfer_file(
            s3, "upload", key, out_path, job["id"],
            ExtraArgs={"ContentType": "application/geo+json"},
        )
        ledger_record(conn, key, job["org_id"], "analysis-artifact", size, job.get("target_item_id"))

        new_params = dict(params)
        new_params["artifactKey"] = key
        new_params["featureCount"] = len(out_features)
        with conn.cursor() as cur:
            token = job.get("claim_token")
            if token:
                present_lease(cur, token)
            cur.execute(
                """
                UPDATE analysis_job
                SET state = 'ingest', params = %s, progress = 80,
                    claim_token = NULL
                WHERE id = %s AND state = 'running'
                  AND claim_token = %s::uuid
                """,
                (json.dumps(new_params), job["id"], token),
            )
            flipped = cur.rowcount
        conn.commit()
        if flipped == 0:
            try:
                s3.delete_object(Bucket=BUCKET, Key=key)
                ledger_deleted(conn, key, job["org_id"])
            except Exception:
                pass
            raise JobCancelled()
        # Best-effort cleanup of the staged zones input.
        try:
            s3.delete_object(Bucket=BUCKET, Key=zones_key)
            ledger_deleted(conn, zones_key, job["org_id"])
        except Exception:
            pass
        return "handoff"
    finally:
        shutil.rmtree(work, ignore_errors=True)


def do_steepness(conn, s3, job) -> None:
    """Steepness (slope) map from an elevation COG.

    gdaldem slope in degrees, colored through a fixed green-to-red
    ramp (flat to steep) into an RGBA COG that rides the normal
    cog->pmtiles pyramid path. Nodata stays transparent.
    """
    source, source_org = item_source(conn, job["source_item_id"])
    source_key = pinned_source_key(
        source, TILE_LAYER_KIND, "cogStorageKey", "storageKey", org_id=source_org
    )
    if not source_key:
        raise RuntimeError("The elevation layer has no file.")

    work = SCRATCH / f"job-{job['id']}"
    work.mkdir(parents=True, exist_ok=True)
    try:
        src = work / "elevation.tif"
        log(f"  downloading {source_key}")
        transfer_file(s3, "download", source_key, src, job["id"])
        set_progress(conn, job["id"], 15)

        from osgeo import gdal

        gdal.UseExceptions()
        ds = gdal.Open(str(src))
        gt = ds.GetGeoTransform()
        res = abs(gt[1])
        center_y = gt[3] + gt[5] * ds.RasterYSize / 2
        ds = None
        # The DEM is web mercator (do_elevation always writes
        # GoogleMapsCompatible), whose horizontal unit is cos(lat)
        # ground meters. Without -s every slope came out flatter
        # (a true 30 degrees read as 24 at 39 N).
        scale = 1.0 / mercator_units_per_meter(mercator_y_to_lat(center_y))

        slope = work / "slope.tif"
        run(
            [
                "gdaldem",
                "slope",
                str(src),
                str(slope),
                "-compute_edges",
                "-s",
                f"{scale:.9f}",
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 55)

        # Degrees -> color. Stops chosen for how people talk about
        # ground: walkable, gentle, noticeable, steep, very steep,
        # cliff-like. Values between stops interpolate.
        colors = work / "colors.txt"
        colors.write_text(
            "nv 0 0 0 0\n"
            "0 34 139 34 255\n"
            "5 154 205 50 255\n"
            "10 255 221 51 255\n"
            "20 255 140 0 255\n"
            "30 205 60 40 255\n"
            "45 139 26 26 255\n"
            "90 92 10 10 255\n"
        )
        rgba = work / "rgba.tif"
        run(
            [
                "gdaldem",
                "color-relief",
                str(slope),
                str(colors),
                str(rgba),
                "-alpha",
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 75)

        cog = work / "steepness.cog.tif"
        run(
            [
                "gdal_translate",
                str(rgba),
                str(cog),
                "-of",
                "COG",
                "-co",
                "COMPRESS=DEFLATE",
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 85)

        key = storage_key("item-tile-layer", job["org_id"])
        size = cog.stat().st_size
        log(f"  uploading {size} bytes to {key}")
        transfer_file(
            s3, "upload", key, cog, job["id"],
            ExtraArgs={"ContentType": "image/tiff"},
        )
        ledger_record(conn, key, job["org_id"], "item-tile-layer", size, job.get("target_item_id"))
        set_progress(conn, job["id"], 95)

        bbox = wgs84_bbox(cog)
        max_zoom = max(0, min(19, math.ceil(math.log2(156543.03 / res))))
        data = {
            "version": 1,
            "format": "cog",
            "kind": "raster",
            "storageKey": key,
            "storageUrl": f"/api/portal/storage/private/{key}",
            "fileName": "steepness.tif",
            "sizeBytes": size,
            "uploadedAt": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
            "originalFormat": "cog",
            "cogStorageKey": key,
            "cogStorageUrl": f"/api/portal/storage/private/{key}",
            "cogSizeBytes": size,
            "processingState": "cog-ready",
            "tileType": "png",
            "maxZoom": max_zoom,
            "minZoom": 0,
            "tileUrl": f"cog:///api/portal/tile-layer/{job['target_item_id']}/file",
        }
        if bbox:
            data["bbox"] = bbox
            data["centerLng"] = (bbox[0] + bbox[2]) / 2
            data["centerLat"] = (bbox[1] + bbox[3]) / 2
            data["centerZoom"] = max(0, max_zoom - 3)
        # Patch, not replace: every key in `data` is worker-owned;
        # anything the API added to the item while the job ran
        # survives the merge (see merge_item_data).
        merge_item_data(conn, job["target_item_id"], data)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def do_heightmap(conn, s3, job) -> None:
    """Height above ground: surface model minus ground model.

    Two streamed PDAL grids over ONE explicit bounds (the ground
    subset's extent can differ from the full cloud's, and implicit
    grids would misalign), differenced with gdal_calc while masking
    either side's nodata, clamped at zero (grid interpolation can
    dip the surface under the ground near edges), then colored
    through a green ramp: nothing standing = transparent, taller =
    deeper green.
    """
    params = job["params"] or {}
    resolution = float(params.get("resolution", 1.0))
    if not (0.25 <= resolution <= 50):
        raise RuntimeError("Resolution must be between 0.25 and 50 meters.")

    source, source_org = item_source(conn, job["source_item_id"])
    source_key = pinned_source_key(source, POINT_CLOUD_KIND, "storageKey", org_id=source_org)
    if not source_key:
        raise RuntimeError("Source point cloud has no uploaded file.")

    work = SCRATCH / f"job-{job['id']}"
    work.mkdir(parents=True, exist_ok=True)
    try:
        src = work / "source.copc.laz"
        log(f"  downloading {source_key}")
        transfer_file(s3, "download", source_key, src, job["id"])
        set_progress(conn, job["id"], 10)

        # #208: both surfaces grid chunked over the SAME explicit
        # bounds (grid_chunked always pins the lattice to them), so
        # DSM and DTM stay cell-aligned for the subtraction no
        # matter how the ground subset's extent differs.
        bounds = metric_cloud_bounds(source, src, conn, job["id"])
        dsm = grid_chunked(
            src, work, "dsm", resolution, bounds,
            ground_only=False, output_type="max",
            conn=conn, job_id=job["id"], prog_from=10, prog_to=40,
            nodata=-9999,
        )
        set_progress(conn, job["id"], 40)
        dtm = grid_chunked(
            src, work, "dtm", resolution, bounds,
            ground_only=True, output_type="idw",
            conn=conn, job_id=job["id"], prog_from=40, prog_to=65,
            nodata=-9999,
        )
        set_progress(conn, job["id"], 65)

        height = work / "height.tif"
        run(
            [
                "gdal_calc.py",
                "-A",
                str(dsm),
                "-B",
                str(dtm),
                "--calc",
                "where((A==-9999)|(B==-9999), -9999, maximum(A-B, 0))",
                "--NoDataValue=-9999",
                "--outfile",
                str(height),
                "--co",
                "COMPRESS=DEFLATE",
                "--co",
                "TILED=YES",
                "--quiet",
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 75)

        # Meters of standing height -> color. Under half a meter is
        # grass and noise, so it fades to fully transparent and the
        # basemap shows through where nothing stands.
        colors = work / "colors.txt"
        colors.write_text(
            "nv 0 0 0 0\n"
            "0 0 0 0 0\n"
            "0.5 220 235 210 60\n"
            "2 178 216 160 140\n"
            "5 140 195 120 200\n"
            "10 90 165 90 230\n"
            "20 45 130 60 255\n"
            "30 20 100 45 255\n"
            "60 8 60 30 255\n"
        )
        rgba = work / "rgba.tif"
        run(
            [
                "gdaldem",
                "color-relief",
                str(height),
                str(colors),
                str(rgba),
                "-alpha",
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 82)

        cog = work / "height.cog.tif"
        run(
            [
                "gdal_translate",
                str(rgba),
                str(cog),
                "-of",
                "COG",
                "-co",
                "COMPRESS=DEFLATE",
            ],
            work,
            conn,
            job["id"],
        )
        set_progress(conn, job["id"], 88)

        key = storage_key("item-tile-layer", job["org_id"])
        size = cog.stat().st_size
        log(f"  uploading {size} bytes to {key}")
        transfer_file(
            s3, "upload", key, cog, job["id"],
            ExtraArgs={"ContentType": "image/tiff"},
        )
        ledger_record(conn, key, job["org_id"], "item-tile-layer", size, job.get("target_item_id"))
        set_progress(conn, job["id"], 95)

        bbox = wgs84_bbox(cog)
        max_zoom = max(
            0, min(19, math.ceil(math.log2(156543.03 / resolution)))
        )
        data = {
            "version": 1,
            "format": "cog",
            "kind": "raster",
            "storageKey": key,
            "storageUrl": f"/api/portal/storage/private/{key}",
            "fileName": f"height-above-ground-{resolution:g}m.tif",
            "sizeBytes": size,
            "uploadedAt": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
            "originalFormat": "cog",
            "cogStorageKey": key,
            "cogStorageUrl": f"/api/portal/storage/private/{key}",
            "cogSizeBytes": size,
            "processingState": "cog-ready",
            "tileType": "png",
            "maxZoom": max_zoom,
            "minZoom": 0,
            "tileUrl": f"cog:///api/portal/tile-layer/{job['target_item_id']}/file",
        }
        if bbox:
            data["bbox"] = bbox
            data["centerLng"] = (bbox[0] + bbox[2]) / 2
            data["centerLat"] = (bbox[1] + bbox[3]) / 2
            data["centerZoom"] = max(0, max_zoom - 3)
        # Patch, not replace: every key in `data` is worker-owned;
        # anything the API added to the item while the job ran
        # survives the merge (see merge_item_data).
        merge_item_data(conn, job["target_item_id"], data)
    finally:
        shutil.rmtree(work, ignore_errors=True)


# ---- SAM click-to-outline: image embeddings ----------------------
#
# The magic-outline digitizing tool runs MobileSAM split in two:
# the heavy image ENCODER runs here (one job per 1024px map window,
# cached forever in MinIO), and the light mask DECODER runs in the
# browser per click. This handler is the encoder half.
#
# Window addressing: "supertiles" of 1024px on the standard web
# mercator grid, i.e. tile coords at zoom (z - 2). One embedding
# is 256x64x64 float32 = 4 MiB; the cache key is
# sam-embed/<itemId>/<z>/<gx>/<gy>.bin with a sibling .json.

SAM_ENCODER_PATH = os.environ.get(
    "SAM_ENCODER_PATH", "/models/mobilesam-encoder.onnx"
)
WEBMERC_HALF = 20037508.342789244
_SAM_SESSION = None


def sam_session():
    """Lazy-load the ONNX encoder once per worker process."""
    global _SAM_SESSION
    if _SAM_SESSION is None:
        import onnxruntime

        _SAM_SESSION = onnxruntime.InferenceSession(
            SAM_ENCODER_PATH, providers=["CPUExecutionProvider"]
        )
    return _SAM_SESSION


def supertile_bounds(z: int, gx: int, gy: int):
    """Web-mercator bounds of a 1024px supertile (= 4x4 z-tiles)."""
    n = 2 ** (z - 2)
    size = (2 * WEBMERC_HALF) / n
    x0 = -WEBMERC_HALF + gx * size
    y1 = WEBMERC_HALF - gy * size
    return x0, y1 - size, x0 + size, y1


# Cached embeddings kept per imagery item. One supertile is a 4 MiB
# .bin plus a small .json, so the cap holds an item's cache near
# 512 MiB. They count against the imagery owner's storage; past the
# cap the least recently used supertiles are removed (the API notes
# each read in storage_object.last_read_at).
SAM_EMBED_MAX_CELLS_PER_ITEM = 128


def sam_embed_cell(key: str, item_id: str) -> str | None:
    """The supertile a cached embedding key belongs to (the key without
    its .bin/.json ending), or None when the key is not an embedding
    of `item_id` in either layout."""
    parsed = parse_object_key(key)
    if parsed is None or parsed[0] != "sam-embed":
        return None
    rest = parsed[2]
    if not rest.startswith(f"{item_id}/"):
        return None
    for ext in (".bin", ".json"):
        if key.endswith(ext):
            return key[: -len(ext)]
    return None


def sam_embed_evictions(rows, item_id: str, cap: int, keep_base: str | None = None) -> list:
    """Rows (key, org_id, last_used) of an item's live cached embeddings
    to remove so at most `cap` supertiles stay: whole supertiles, least
    recently used first, never `keep_base`. Pure, for the unit tests."""
    cells: dict = {}
    for key, org, used in rows:
        cell = sam_embed_cell(key, item_id)
        if cell is None:
            continue
        entry = cells.setdefault(cell, {"used": used, "rows": []})
        if used is not None and (entry["used"] is None or used > entry["used"]):
            entry["used"] = used
        entry["rows"].append((key, org))
    over = len(cells) - cap
    if over <= 0:
        return []
    candidates = [c for c in cells if c != keep_base]
    candidates.sort(key=lambda c: (cells[c]["used"] is not None, cells[c]["used"] or 0, c))
    out = []
    for cell in candidates[:over]:
        out.extend(cells[cell]["rows"])
    return out


def evict_sam_embeddings(conn, s3, item_id: str, org_id, keep_base: str | None = None) -> int:
    """Keep an item's cached embeddings within the per-item cap. Best
    effort: a failure leaves the extra cells for the next write. Only
    rows of `org_id`, the imagery item's org, are considered."""
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT key, org_id::text, COALESCE(last_read_at, created_at) FROM storage_object "
                "WHERE org_id = %s::uuid AND item_id = %s::uuid AND kind = 'sam-embed' "
                "AND deleted_at IS NULL",
                (str(org_id), item_id),
            )
            rows = cur.fetchall()
        conn.commit()
    except Exception as err:  # noqa: BLE001 - the cap is best effort
        conn.rollback()
        log(f"  embedding cache: could not list cached cells: {err}")
        return 0
    removed = 0
    for key, org in sam_embed_evictions(rows, item_id, SAM_EMBED_MAX_CELLS_PER_ITEM, keep_base):
        try:
            s3.delete_object(Bucket=BUCKET, Key=key)
        except Exception as err:  # noqa: BLE001
            log(f"  embedding cache: could not remove {key}: {err}")
            continue
        ledger_deleted(conn, key, org)
        removed += 1
    if removed:
        log(f"  embedding cache: removed {removed} least recently used objects")
    return removed


def do_sam_embed(conn, s3, job) -> None:
    params = job["params"] or {}
    z = int(params["z"])
    gx = int(params["gx"])
    gy = int(params["gy"])
    if not (14 <= z <= 22):
        raise RuntimeError("Zoom in further to use the outline tool.")

    source, source_org = item_source(conn, job["source_item_id"])
    key = pinned_source_key(source, TILE_LAYER_KIND, "cogStorageKey", org_id=source_org)
    if not key:
        raise RuntimeError("This imagery layer has no image file.")

    import numpy as np
    from osgeo import gdal

    gdal.UseExceptions()
    # Windowed read straight from MinIO: GDAL's S3 filesystem with
    # the endpoint pointed at the internal MinIO service. Only the
    # blocks under the window are fetched, so embedding a view
    # costs a few MB, not the whole county image.
    endpoint = os.environ.get("MINIO_ENDPOINT", "http://minio:9000")
    gdal.SetConfigOption(
        "AWS_S3_ENDPOINT", endpoint.replace("http://", "").replace("https://", "")
    )
    gdal.SetConfigOption("AWS_HTTPS", "NO" if endpoint.startswith("http://") else "YES")
    gdal.SetConfigOption("AWS_VIRTUAL_HOSTING", "FALSE")
    gdal.SetConfigOption("AWS_ACCESS_KEY_ID", os.environ["MINIO_ACCESS_KEY"])
    gdal.SetConfigOption("AWS_SECRET_ACCESS_KEY", os.environ["MINIO_SECRET_KEY"])

    x0, y0, x1, y1 = supertile_bounds(z, gx, gy)
    src_path = f"/vsis3/{BUCKET}/{key}"
    set_progress(conn, job["id"], 10)
    ds = gdal.Open(src_path)
    try:
        window = gdal.Translate(
            "/vsimem/sam-window.tif",
            ds,
            projWin=[x0, y1, x1, y0],
            width=1024,
            height=1024,
            resampleAlg="bilinear",
        )
        arr = window.ReadAsArray()  # (bands, 1024, 1024)
        window = None
    finally:
        ds = None
        try:
            gdal.Unlink("/vsimem/sam-window.tif")
        except Exception:
            pass
    set_progress(conn, job["id"], 35)

    if arr is None:
        raise RuntimeError("Could not read the imagery under this view.")
    if arr.ndim == 2:  # single band -> fake RGB
        arr = np.stack([arr, arr, arr])
    rgb = arr[:3].astype(np.float32)  # (3, 1024, 1024)
    # SAM's ImageNet-style normalization, channel order RGB.
    mean = np.array([123.675, 116.28, 103.53], dtype=np.float32).reshape(3, 1, 1)
    std = np.array([58.395, 57.12, 57.375], dtype=np.float32).reshape(3, 1, 1)
    tensor = ((rgb - mean) / std)[np.newaxis, ...]  # (1, 3, 1024, 1024)

    sess = sam_session()
    input_name = sess.get_inputs()[0].name
    set_progress(conn, job["id"], 45)
    (embedding,) = sess.run(None, {input_name: tensor})
    set_progress(conn, job["id"], 85)
    emb = np.ascontiguousarray(embedding.astype(np.float32))

    # Embeddings belong to the imagery item's org (the viewer who asked
    # may be reading another org's public layer). Same layout the API
    # reads first: sam-embed/o/<orgId>/<itemId>/<z>/<gx>/<gy>.
    item_org = source_org
    base = f"{org_prefix('sam-embed', item_org)}{job['source_item_id']}/{z}/{gx}/{gy}"
    emb_bytes = emb.tobytes()
    s3.put_object(
        Bucket=BUCKET,
        Key=f"{base}.bin",
        Body=emb_bytes,
        ContentType="application/octet-stream",
    )
    ledger_record(conn, f"{base}.bin", item_org, "sam-embed", len(emb_bytes), job["source_item_id"])
    meta = json.dumps(
        {
            "version": "mobilesam-v1",
            "shape": list(emb.shape),
            "mercBounds": [x0, y0, x1, y1],
            "z": z,
            "gx": gx,
            "gy": gy,
        }
    ).encode()
    s3.put_object(
        Bucket=BUCKET,
        Key=f"{base}.json",
        Body=meta,
        ContentType="application/json",
    )
    ledger_record(conn, f"{base}.json", item_org, "sam-embed", len(meta), job["source_item_id"])
    evict_sam_embeddings(conn, s3, job["source_item_id"], item_org, keep_base=base)


def copc_header_meta(path: Path, conn=None, job_id: str | None = None) -> dict:
    """Lift point count, bounds, LAS version, point format, RGB flag,
    and CRS WKT from a COPC/LAS file via `pdal info --metadata`.
    Mirrors what the TypeScript finalize path reads from a single
    upload, so a merged cloud (#200) carries the same metadata a
    hand-uploaded one does. Runs through run() so a slow header read
    on a giant merged file (capped at 15 min, beyond the 10-min
    reclaim window) keeps beating the job heartbeat."""
    stdout = run(
        ["pdal", "info", "--metadata", str(path)],
        path.parent,
        conn,
        job_id,
        timeout=900,
        capture_stdout=True,
    )
    m = (json.loads(stdout or "{}") or {}).get("metadata", {}) or {}
    # Some PDAL builds nest the header under the reader stage name;
    # normalize to whichever dict actually carries the point count.
    if "count" not in m:
        for v in m.values():
            if isinstance(v, dict) and "count" in v:
                m = v
                break
    pdrf = int(m.get("dataformat_id", 0))
    srs = m.get("srs") if isinstance(m.get("srs"), dict) else {}
    wkt = (
        srs.get("compoundwkt")
        or srs.get("wkt")
        or m.get("comp_spatialreference")
        or m.get("spatialreference")
        or ""
    )
    return {
        "count": int(m.get("count", 0)),
        "bounds": [
            float(m["minx"]),
            float(m["miny"]),
            float(m["minz"]),
            float(m["maxx"]),
            float(m["maxy"]),
            float(m["maxz"]),
        ],
        "pointFormat": pdrf,
        "lasVersion": f"{m.get('major_version', 1)}.{m.get('minor_version', 4)}",
        # COPC allows point formats 6/7/8; 7 and 8 carry RGB. Include
        # the older RGB formats too so a pre-COPC source is read right.
        "hasRgb": pdrf in (2, 3, 5, 7, 8),
        "crsWkt": wkt,
    }


_WKT_UNIT_RE = re.compile(
    r'\b(LENGTHUNIT|ANGLEUNIT|SCALEUNIT|TIMEUNIT|UNIT)\s*\[\s*"([^"]*)"\s*,\s*([0-9.eE+-]+)'
)
_ANGLE_UNIT_NAMES = ("degree", "radian", "grad", "arc-second", "arc-minute", "gon")


def _same_crs(wkts: list[str]) -> bool:
    """True when every WKT names the same coordinate system.

    Compared with GDAL, not as text: one CRS written by different tools
    (WKT1 vs WKT2, extra AUTHORITY nodes) must not read as a mismatch.
    Falls back to normalized text if GDAL cannot be loaded or a WKT will
    not parse, and then only refuses a clear text difference.
    """
    try:
        from osgeo import osr

        srs = []
        for w in wkts:
            ref = osr.SpatialReference()
            if ref.ImportFromWkt(w) != 0:
                raise ValueError("unparseable WKT")
            srs.append(ref)
        return all(srs[0].IsSame(o) for o in srs[1:])
    except Exception:
        return len({" ".join(w.split()) for w in wkts}) <= 1


def tile_crs_problem(wkts: list[str]) -> str | None:
    """A plain-language reason these tiles cannot be merged, or None.

    A LAZ with no coordinate system, or tiles in different systems,
    make untwine fail with output that is not fit to show. Compared
    as normalized text: tiles written by one tool carry the same WKT.
    """
    missing = sum(1 for w in wkts if not w.strip())
    if missing:
        which = "This lidar file has" if len(wkts) == 1 else (
            f"{missing} of {len(wkts)} lidar tiles have"
        )
        return (
            f"{which} no coordinate system, so it cannot be placed on the "
            "map. Add the coordinate system in the lidar software that "
            "made the file (or re-export it with one), then upload it again."
        )
    if not _same_crs(wkts):
        return (
            "These lidar tiles use different coordinate systems, so they "
            "cannot be merged into one point cloud. Re-export them all in "
            "the same coordinate system and upload them again."
        )
    return None


def non_metric_crs_reason(wkt: str) -> str | None:
    """Why a cloud's CRS cannot be gridded in meters, or None.

    Resolution goes to PDAL's writers.gdal in CRS units and Z is
    carried through as is, while the API, the terrain layer and the
    contour fields all treat both as meters. A geographic CRS or any
    length unit other than the metre (horizontal or vertical) would
    grid at the wrong cell size and store feet as meters. An empty WKT
    is unknown and passes, as before. Parsed from the WKT text so the
    check does not depend on GDAL's Python bindings.
    """
    if not wkt:
        return None
    if not re.search(r"\b(PROJCS|PROJCRS|PROJECTEDCRS)\s*\[", wkt):
        return (
            "This point cloud uses a geographic coordinate system "
            "(degrees). Reproject it to a projected system in meters, "
            "then run the analysis again."
        )
    for kind, name, factor in _WKT_UNIT_RE.findall(wkt):
        if kind in ("ANGLEUNIT", "SCALEUNIT", "TIMEUNIT"):
            continue
        if any(a in name.lower() for a in _ANGLE_UNIT_NAMES):
            continue
        try:
            f = float(factor)
        except ValueError:
            continue
        if abs(f - 1.0) > 1e-6:
            return (
                f"This point cloud is in {name} units. Analyses here grid "
                "and label elevations in meters, so reproject the cloud to "
                "a system in meters (horizontal and vertical), then run "
                "the analysis again."
            )
    return None


def metric_cloud_bounds(source: dict, src: Path, conn, job_id: str) -> list[float]:
    """The cloud's bounds, after refusing a CRS that is not in meters.

    Uses the item's stamped bounds and crsWkt when present, otherwise
    one header read supplies both.
    """
    bounds = source.get("bounds")
    wkt = source.get("crsWkt")
    if not bounds or wkt is None:
        meta = copc_header_meta(src, conn, job_id)
        bounds = bounds or meta["bounds"]
        if wkt is None:
            wkt = meta.get("crsWkt") or ""
    reason = non_metric_crs_reason(wkt)
    if reason:
        raise RuntimeError(reason)
    return bounds


def bounds_to_wgs84(bounds: list[float], wkt: str) -> list[float] | None:
    """[w, s, e, n] from native bounds + WKT via osr. None on failure;
    the viewer just skips the pre-load bounding when it is absent."""
    if not wkt:
        return None
    try:
        from osgeo import osr

        src = osr.SpatialReference()
        src.ImportFromWkt(wkt)
        dst = osr.SpatialReference()
        dst.ImportFromEPSG(4326)
        src.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        dst.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        tx = osr.CoordinateTransformation(src, dst)
        corners = [
            (bounds[0], bounds[1]),
            (bounds[0], bounds[4]),
            (bounds[3], bounds[1]),
            (bounds[3], bounds[4]),
        ]
        pts = [tx.TransformPoint(x, y)[:2] for x, y in corners]
        lons = [p[0] for p in pts]
        lats = [p[1] for p in pts]
        return [min(lons), min(lats), max(lons), max(lats)]
    except Exception:
        return None


def do_colorize(conn, s3, job) -> None:
    """Paint a point cloud with RGB from an imagery COG (#186).

    Downloads the source COPC and the chosen imagery raster, warps
    the raster into the cloud's native CRS (filters.colorization
    requires a shared coordinate system), runs PDAL
    filters.colorization to sample Red/Green/Blue onto each point,
    builds a COPC with untwine (same path as the merge worker so
    the viewer gets a streaming RGB file), and stamps the
    pre-created point_cloud target 'ready' with hasRgb=true. The
    source cloud is never modified.
    """
    params = job["params"] or {}
    raster_item_id = params.get("rasterItemId")
    if not raster_item_id:
        raise RuntimeError("No imagery layer was selected for colorize.")
    target_id = job.get("target_item_id")
    if not target_id:
        raise RuntimeError("Colorize job is missing its target item.")

    source, source_org = item_source(conn, job["source_item_id"])
    source_key = pinned_source_key(source, POINT_CLOUD_KIND, "storageKey", org_id=source_org)
    if not source_key:
        raise RuntimeError("Source point cloud has no uploaded file.")

    raster, raster_org = item_source(conn, raster_item_id)
    if raster.get("dem"):
        raise RuntimeError(
            "Elevation layers have no color to paint with. "
            "Pick an aerial or satellite imagery layer."
        )
    raster_key = pinned_source_key(
        raster, TILE_LAYER_KIND, "cogStorageKey", "storageKey", org_id=raster_org
    )
    if not raster_key:
        raise RuntimeError("The imagery layer has no image file yet.")

    work = SCRATCH / f"colorize-{job['id']}"
    work.mkdir(parents=True, exist_ok=True)
    try:
        src = work / "source.copc.laz"
        raster_path = work / "imagery.tif"
        log(f"  downloading point cloud {source_key}")
        transfer_file(s3, "download", source_key, src, job["id"])
        set_progress(conn, job["id"], 10)
        log(f"  downloading imagery {raster_key}")
        transfer_file(s3, "download", raster_key, raster_path, job["id"])
        set_progress(conn, job["id"], 25)

        meta = copc_header_meta(src, conn, job["id"])
        crs_wkt = meta.get("crsWkt") or ""
        # filters.colorization samples in the point CRS. Imagery
        # COGs are usually EPSG:3857 after the tile pipeline; warp
        # when we know the cloud CRS so the sample lands on the
        # right ground. Without a CRS, try the raw raster and let
        # PDAL refuse with its own error if the systems differ.
        color_raster = raster_path
        if crs_wkt:
            # Write WKT to a file: compound WKT is long and full of
            # brackets/quotes that are unsafe as a bare argv token.
            wkt_file = work / "cloud.wkt"
            wkt_file.write_text(crs_wkt)
            warped = work / "imagery-in-cloud-crs.tif"
            log("  warping imagery into the point cloud CRS")
            # Only the cloud's footprint (plus a small margin): warping
            # a whole county mosaic for one tile's worth of points
            # cost tens of GB of scratch and hours for nothing.
            b = meta.get("bounds") or []
            clip: list[str] = []
            if len(b) == 6:
                pad = max(b[3] - b[0], b[4] - b[1]) * 0.01 + 1.0
                clip = [
                    "-te",
                    str(b[0] - pad),
                    str(b[1] - pad),
                    str(b[3] + pad),
                    str(b[4] + pad),
                ]
            run_long(
                [
                    "gdalwarp",
                    "-t_srs",
                    str(wkt_file),
                    *clip,
                    "-r",
                    "bilinear",
                    "-of",
                    "GTiff",
                    "-co",
                    "COMPRESS=DEFLATE",
                    "-co",
                    "TILED=YES",
                    str(raster_path),
                    str(warped),
                ],
                work,
                conn,
                job["id"],
                ANALYSIS_TIMEOUT_SEC,
                25,
                40,
            )
            color_raster = warped
        set_progress(conn, job["id"], 40)

        colored_laz = work / "colored.laz"
        pipeline = work / "colorize.json"
        # Band map: aerial/satellite COGs are RGB (or RGBA); take
        # the first three bands. Scale 1.0 keeps 8-bit imagery in
        # the 0..255 range PDAL's RGB dimensions expect.
        pipeline.write_text(
            json.dumps(
                {
                    "pipeline": [
                        {
                            "type": "readers.copc",
                            "filename": str(src),
                        },
                        {
                            "type": "filters.colorization",
                            "raster": str(color_raster),
                            "dimensions": "Red:1:1.0, Green:2:1.0, Blue:3:1.0",
                        },
                        {
                            "type": "writers.las",
                            "filename": str(colored_laz),
                            "forward": "all",
                            "extra_dims": "all",
                        },
                    ]
                }
            )
        )
        log("  colorizing points from imagery (PDAL)")
        # Standard mode (no --stream): writers.las with RGB upgrade
        # is not reliably streamable across PDAL builds, and the
        # ANALYSIS_TIMEOUT_SEC wall already bounds a runaway.
        run_long(
            ["pdal", "pipeline", str(pipeline)],
            work,
            conn,
            job["id"],
            ANALYSIS_TIMEOUT_SEC,
            40,
            70,
        )
        if not colored_laz.exists():
            raise RuntimeError("Colorize produced no output file.")
        set_progress(conn, job["id"], 70)

        # untwine builds the COPC octree the viewer streams; same
        # path as copc-build so RGB-carrying format 7/8 lands right.
        colored_copc = work / "colored.copc.laz"
        run_with_disk_watchdog(
            [
                "untwine",
                "--files",
                str(colored_laz),
                "--output_dir",
                str(colored_copc),
            ],
            work,
            SCRATCH,
            SCRATCH_MIN_RESERVE_BYTES,
            MERGE_TIMEOUT_SEC,
            conn=conn,
            job_id=job["id"],
        )
        if not colored_copc.exists():
            raise RuntimeError("Building the colored COPC produced no file.")
        set_progress(conn, job["id"], 88)

        out_meta = copc_header_meta(colored_copc, conn, job["id"])
        key = storage_key("item-point-cloud", job["org_id"])
        size = colored_copc.stat().st_size
        log(
            f"  uploading colored COPC ({size} bytes, "
            f"{out_meta['count']} pts, hasRgb={out_meta['hasRgb']}) to {key}"
        )
        transfer_file(s3, "upload", key, colored_copc, job["id"])
        ledger_record(conn, key, job["org_id"], "item-point-cloud", size, job.get("target_item_id"))
        set_progress(conn, job["id"], 95)

        patch = {
            "version": 1,
            "format": "copc",
            "storageKey": key,
            "storageUrl": f"/api/portal/storage/private/{key}",
            "fileName": "colorized.copc.laz",
            "sizeBytes": size,
            "uploadedAt": time.strftime(
                "%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()
            ),
            "pointCount": out_meta["count"],
            "bounds": out_meta["bounds"],
            "lasVersion": out_meta["lasVersion"],
            "pointFormat": out_meta["pointFormat"],
            # Force true: colorize's whole point is to produce RGB.
            # Header sniff can lag a build that wrote dims another way.
            "hasRgb": True,
            "dataUrl": f"/api/portal/point-cloud/{target_id}/file.copc.laz",
            "processingState": "ready",
        }
        if out_meta["crsWkt"]:
            patch["crsWkt"] = out_meta["crsWkt"]
        bbox = bounds_to_wgs84(out_meta["bounds"], out_meta["crsWkt"])
        if bbox:
            patch["bboxWgs84"] = bbox
        # Clear a stale failure note from a prior retry; || cannot
        # remove keys, so subtract processingError first.
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE item
                SET data_json = (data_json - 'processingError') || %s::jsonb,
                    updated_at = now()
                WHERE id = %s
                """,
                (json.dumps(patch), target_id),
            )
        conn.commit()
    except Exception as exc:
        try:
            conn.rollback()
        except Exception:
            pass
        msg = str(exc)
        low = msg.lower()
        user_facing = any(
            kw in low
            for kw in (
                "no imagery",
                "no color",
                "no image file",
                "no uploaded file",
                "produced no",
                "working space",
                "protect the disk",
            )
        )
        if isinstance(exc, JobCancelled):
            user_facing = True
            msg = (
                "You cancelled this colorize before it finished. "
                "The source point cloud is unchanged; try again anytime."
            )
        try:
            merge_item_data(
                conn,
                target_id,
                {
                    "processingState": "failed",
                    "processingError": (
                        msg[:400]
                        if user_facing
                        else (
                            "The point cloud could not be colored from that "
                            "imagery. Check that the aerial covers the same "
                            "area and shares a usable coordinate system."
                        )
                    ),
                },
            )
        except Exception:
            conn.rollback()
        raise
    finally:
        shutil.rmtree(work, ignore_errors=True)


def do_copc_build(conn, s3, job) -> None:
    """Merge several lidar tiles into one COPC (#200).

    Downloads the retained source tiles named in params.sourceKeys,
    runs untwine to build a single-file COPC over the whole set,
    lifts the merged header, uploads it, and stamps the point_cloud
    item 'ready'. Re-runnable by design: adding tiles later re-
    enqueues this over the full source set, and the item swaps to
    the freshly merged file with no gap in what the viewer serves
    (the old merged COPC is deleted only after the new one is live).
    """
    params = job["params"] or {}
    source_keys = params.get("sourceKeys") or []
    if not source_keys:
        raise RuntimeError("No source tiles to merge.")
    item_id = job["target_item_id"] or job["source_item_id"]
    # Existence check only, before we download gigabytes for a
    # deleted item. The data itself is deliberately NOT retained: a
    # merge runs for hours and the API keeps updating this item
    # meanwhile (newly uploaded source tiles land in sourceKeys), so
    # the final stamp below re-reads current state inside its own
    # transaction instead of trusting a job-start snapshot. The org is
    # what every source tile's key must name.
    _, item_org = item_source(conn, item_id)
    for key in source_keys:
        require_job_key(key, item_org, POINT_CLOUD_KIND, "A source tile")

    work = SCRATCH / f"copc-{job['id']}"
    srcdir = work / "src"
    srcdir.mkdir(parents=True, exist_ok=True)
    try:
        # Pre-flight disk check (#203). Sum the source sizes and refuse
        # up front if scratch can't hold the download plus untwine's
        # much larger out-of-core temp, rather than filling the disk.
        total_src = 0
        t_start = time.time()
        for key in source_keys:
            try:
                total_src += int(
                    s3.head_object(Bucket=BUCKET, Key=key)["ContentLength"]
                )
            except Exception as err:
                raise RuntimeError(f"A source tile is missing: {key} ({err})")
        needed = int(total_src * SCRATCH_SAFETY_FACTOR)
        avail = free_bytes(SCRATCH)
        log(
            f"  {len(source_keys)} tiles, {total_src // GIB}GB; "
            f"need ~{needed // GIB}GB scratch, {avail // GIB}GB free"
        )
        if avail < needed:
            raise RuntimeError(
                f"This merge of {len(source_keys)} tiles needs about "
                f"{needed // GIB}GB of free working space but only "
                f"{avail // GIB}GB is available. Use fewer tiles, or give "
                "the worker a larger scratch disk."
            )

        t_dl0 = time.time()
        # One shared beat for the whole tile loop: it keeps the
        # heartbeat fresh (and the cancel check live) across a
        # multi-hour download without opening a connection per tile.
        dl_beat = TransferBeat(job["id"])
        try:
            for i, key in enumerate(source_keys):
                dest = srcdir / f"tile-{i:04d}.laz"
                log(
                    f"  downloading source {i + 1}/{len(source_keys)}: {key}"
                )
                transfer_file(
                    s3, "download", key, dest, job["id"], beat=dl_beat
                )
                # Bail if the download itself is eating into the reserve
                # (protects co-located MinIO from a runaway).
                if free_bytes(SCRATCH) < SCRATCH_MIN_RESERVE_BYTES:
                    raise RuntimeError(
                        "Stopped downloading tiles to protect the disk: free "
                        f"space fell below {SCRATCH_MIN_RESERVE_BYTES // GIB}GB. "
                        "Use fewer tiles or a larger scratch disk."
                    )
        finally:
            dl_beat.close()
        download_secs = int(time.time() - t_dl0)
        set_progress(conn, job["id"], 25)

        # Say plainly when the tiles carry no coordinate system, or
        # disagree, instead of letting untwine fail with an opaque
        # error that ends up as the generic "could not be merged".
        crs_problem = tile_crs_problem(
            [
                copc_header_meta(p, conn, job["id"]).get("crsWkt") or ""
                for p in sorted(srcdir.glob("tile-*.laz"))
            ]
        )
        if crs_problem:
            raise RuntimeError(crs_problem)

        # untwine 1.5: single-file COPC is the default output. --files
        # takes the directory of tiles; --output_dir is (despite the
        # name) the output filename. Run under the disk watchdog so an
        # oversize out-of-core temp gets killed before it fills the
        # volume (which would take MinIO down with it).
        merged = work / "merged.copc.laz"
        t_untwine0 = time.time()
        run_with_disk_watchdog(
            ["untwine", "--files", str(srcdir), "--output_dir", str(merged)],
            work,
            SCRATCH,
            SCRATCH_MIN_RESERVE_BYTES,
            MERGE_TIMEOUT_SEC,
            conn=conn,
            job_id=job["id"],
        )
        untwine_secs = int(time.time() - t_untwine0)
        if not merged.exists():
            raise RuntimeError("The merge produced no output file.")
        set_progress(conn, job["id"], 75)

        meta = copc_header_meta(merged, conn, job["id"])
        set_progress(conn, job["id"], 82)

        key = storage_key("item-point-cloud", job["org_id"])
        size = merged.stat().st_size
        # Baseline timing (#205): one structured line per completed
        # merge so we can fit a "X GB / N tiles -> ~H hours" model and
        # reject oversized jobs up front instead of dying at the wall.
        total_secs = int(time.time() - t_start)
        log(
            "MERGE_STATS "
            f"tiles={len(source_keys)} in_bytes={total_src} "
            f"out_bytes={size} points={meta['count']} "
            f"download_secs={download_secs} untwine_secs={untwine_secs} "
            f"total_secs={total_secs}"
        )
        log(f"  uploading merged COPC ({size} bytes, {meta['count']} pts) to {key}")
        transfer_file(s3, "upload", key, merged, job["id"])
        ledger_record(conn, key, job["org_id"], "item-point-cloud", size, job.get("target_item_id"))
        set_progress(conn, job["id"], 92)

        # Final stamp: patch only the keys this worker owns. Writing
        # back a whole dict snapshotted at job start clobbered every
        # concurrent API write; for copc that meant source tiles the
        # user added mid-merge vanished from sourceKeys. The two
        # values that must be derived from CURRENT state (the
        # superseded merged file to delete, the fileName default) are
        # re-read inside this same transaction under the row lock, so
        # nothing can slide in between the read and the write.
        patch = {
            "version": 1,
            "format": "copc",
            "storageKey": key,
            "storageUrl": f"/api/portal/storage/private/{key}",
            "sizeBytes": size,
            "uploadedAt": time.strftime(
                "%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()
            ),
            "pointCount": meta["count"],
            "bounds": meta["bounds"],
            "lasVersion": meta["lasVersion"],
            "pointFormat": meta["pointFormat"],
            "hasRgb": meta["hasRgb"],
            "dataUrl": f"/api/portal/point-cloud/{item_id}/file.copc.laz",
            "processingState": "ready",
        }
        if meta["crsWkt"]:
            patch["crsWkt"] = meta["crsWkt"]
        bbox = bounds_to_wgs84(meta["bounds"], meta["crsWkt"])
        if bbox:
            patch["bboxWgs84"] = bbox

        with conn.cursor() as cur:
            cur.execute(
                "SELECT data_json FROM item WHERE id = %s FOR UPDATE",
                (item_id,),
            )
            row = cur.fetchone()
            current = (
                row[0] if row is not None and isinstance(row[0], dict) else {}
            )
            prev_key = current.get("storageKey")
            if not current.get("fileName"):
                patch["fileName"] = "merged.copc.laz"
            # `- 'processingError'` clears a stale failure note from
            # a previous run; || cannot remove keys, only set them.
            cur.execute(
                """
                UPDATE item
                SET data_json = (data_json - 'processingError') || %s::jsonb,
                    updated_at = now()
                WHERE id = %s
                """,
                (json.dumps(patch), item_id),
            )
        conn.commit()

        # The old merged COPC is now superseded. Never delete a source
        # tile (retained for re-merge) or the file we just wrote.
        if prev_key and prev_key != key and prev_key not in source_keys:
            try:
                s3.delete_object(Bucket=BUCKET, Key=prev_key)
                ledger_deleted(conn, prev_key, job["org_id"])
            except Exception as err:
                log(f"  warn: could not delete old merged {prev_key}: {err}")
    except Exception as exc:
        # Stamp the item 'failed' so the UI stops spinning and shows a
        # reason; re-raise so the job row is marked failed too. The
        # retained sources let the user retry without re-uploading.
        # Surface our own plain-language reasons (disk space, a missing
        # tile) directly; fall back to the generic message for opaque
        # tool failures (an untwine/pdal stderr tail is not user copy).
        # Patch, not replace: writing back the job-start snapshot here
        # had the same clobber problem as the success path, erasing
        # source tiles added while the merge ran.
        msg = str(exc)
        low = msg.lower()
        user_facing = any(
            kw in low
            for kw in ("working space", "protect the disk", "a source tile is missing", "produced no output", "no coordinate system", "different coordinate systems")
        )
        if isinstance(exc, JobCancelled):
            # Not an error: the user stopped the merge. Say so on
            # the item instead of the misleading "could not be
            # merged" text; the retained sources make a re-run a
            # one-click affair.
            user_facing = True
            msg = (
                "You cancelled this merge before it finished. The "
                "source tiles are kept, so you can run the merge "
                "again anytime."
            )
        # Roll back first: if `exc` was a database error, the open
        # transaction is aborted and the stamp below would be
        # rejected until it is cleared.
        try:
            conn.rollback()
        except Exception:
            pass
        try:
            merge_item_data(
                conn,
                item_id,
                {
                    "processingState": "failed",
                    "processingError": (
                        msg[:400]
                        if user_facing
                        else (
                            "The tiles could not be merged. Check that they "
                            "are lidar files (.laz / .las / .copc.laz) in a "
                            "matching coordinate system."
                        )
                    ),
                },
            )
        except Exception:
            conn.rollback()
        raise
    finally:
        shutil.rmtree(work, ignore_errors=True)


def raster_probe(path: Path) -> dict:
    """CRS + band structure of one source raster, via the bindings.

    Raises with a plain-language reason when the source is unusable:
    a mosaic silently missing one input is wrong output, not a
    degraded one, so unreadable sources fail the whole build.
    """
    from osgeo import gdal, osr

    gdal.UseExceptions()
    try:
        ds = gdal.Open(str(path))
    except Exception as err:
        raise RuntimeError(
            f"One of the images could not be read as a raster ({err})."
        )
    wkt = ds.GetProjection()
    if not wkt:
        raise RuntimeError(
            "One of the images has no map coordinates (no CRS). "
            "Export it as a georeferenced GeoTIFF and try again."
        )
    srs = osr.SpatialReference()
    srs.ImportFromWkt(wkt)
    web = osr.SpatialReference()
    web.ImportFromEPSG(3857)
    is_3857 = bool(srs.IsSame(web)) or srs.GetAuthorityCode(None) == "3857"
    has_alpha = False
    has_nodata = False
    for i in range(1, ds.RasterCount + 1):
        band = ds.GetRasterBand(i)
        if band.GetColorInterpretation() == gdal.GCI_AlphaBand:
            has_alpha = True
        if band.GetNoDataValue() is not None:
            has_nodata = True
    return {
        "is3857": is_3857,
        "bands": ds.RasterCount,
        "hasAlpha": has_alpha,
        "hasNodata": has_nodata,
    }


def do_imagery_mosaic(conn, s3, job) -> None:
    """Compose several source rasters into one seamless COG (#199).

    Downloads the retained sources named in params.sourceKeys, warps
    each to web mercator where needed, builds a VRT over the set
    (later sources paint over earlier ones where images overlap, so
    the newest addition wins), bakes a single overview-carrying COG,
    and stamps the tile_layer item 'cog-ready'. From there the
    pyramid worker takes over exactly as if the mosaic had been
    uploaded as one file (photo COGs serve directly, everything else
    gets the PMTiles pyramid). Re-runnable by design: adding images
    later re-enqueues this over the full source set, and the item
    swaps to the fresh mosaic with no gap in what the viewer serves.
    """
    params = job["params"] or {}
    source_keys = params.get("sourceKeys") or []
    if not source_keys:
        raise RuntimeError("No source images to mosaic.")
    item_id = job["target_item_id"] or job["source_item_id"]
    # Existence check only; the final stamp re-reads current state
    # under its own row lock, same reasoning as copc-build.
    _, item_org = item_source(conn, item_id)
    for key in source_keys:
        require_job_key(key, item_org, TILE_LAYER_KIND, "A source image")

    work = SCRATCH / f"mosaic-{job['id']}"
    srcdir = work / "src"
    warpdir = work / "warp"
    srcdir.mkdir(parents=True, exist_ok=True)
    warpdir.mkdir(parents=True, exist_ok=True)
    try:
        # Pre-flight disk check (#203 rule): refuse up front rather
        # than fill the disk under a co-located MinIO.
        total_src = 0
        t_start = time.time()
        for key in source_keys:
            try:
                total_src += int(
                    s3.head_object(Bucket=BUCKET, Key=key)["ContentLength"]
                )
            except Exception as err:
                raise RuntimeError(f"A source image is missing: {key} ({err})")
        needed = int(total_src * MOSAIC_SCRATCH_FACTOR)
        avail = free_bytes(SCRATCH)
        log(
            f"  {len(source_keys)} images, {total_src // GIB}GB; "
            f"need ~{needed // GIB}GB scratch, {avail // GIB}GB free"
        )
        if avail < needed:
            raise RuntimeError(
                f"This mosaic of {len(source_keys)} images needs about "
                f"{needed // GIB}GB of free working space but only "
                f"{avail // GIB}GB is available. Use fewer images, or give "
                "the worker a larger scratch disk."
            )

        t_dl0 = time.time()
        downloaded: list[Path] = []
        dl_beat = TransferBeat(job["id"])
        try:
            for i, key in enumerate(source_keys):
                dest = srcdir / f"src-{i:04d}"
                log(
                    f"  downloading source {i + 1}/{len(source_keys)}: {key}"
                )
                transfer_file(
                    s3, "download", key, dest, job["id"], beat=dl_beat
                )
                downloaded.append(dest)
                if free_bytes(SCRATCH) < SCRATCH_MIN_RESERVE_BYTES:
                    raise RuntimeError(
                        "Stopped downloading images to protect the disk: free "
                        f"space fell below {SCRATCH_MIN_RESERVE_BYTES // GIB}GB. "
                        "Use fewer images or a larger scratch disk."
                    )
        finally:
            dl_beat.close()
        download_secs = int(time.time() - t_dl0)
        set_progress(conn, job["id"], 20)

        # Normalize every source onto web mercator. Sources already
        # in 3857 join the VRT as-is; the rest are warped. The
        # photo test mirrors the pyramid worker's: exactly 3 bands,
        # no alpha, no nodata, across EVERY source. Photos bake to a
        # JPEG COG (the proven county-ortho serving shape); anything
        # else keeps DEFLATE so alpha / nodata / extra bands survive.
        t_gdal0 = time.time()
        vrt_inputs: list[Path] = []
        photo = True
        for i, src in enumerate(downloaded):
            probe = raster_probe(src)
            if probe["bands"] != 3 or probe["hasAlpha"] or probe["hasNodata"]:
                photo = False
            if probe["is3857"]:
                vrt_inputs.append(src)
                continue
            warped = warpdir / f"w-{i:04d}.tif"
            run_with_disk_watchdog(
                [
                    "gdalwarp",
                    "-t_srs", "EPSG:3857",
                    "-r", "bilinear",
                    "-of", "GTiff",
                    "-co", "TILED=YES",
                    "-co", "COMPRESS=DEFLATE",
                    "-co", "BIGTIFF=IF_SAFER",
                    str(src),
                    str(warped),
                ],
                work,
                SCRATCH,
                SCRATCH_MIN_RESERVE_BYTES,
                MOSAIC_TIMEOUT_SEC,
                conn=conn,
                job_id=job["id"],
            )
            vrt_inputs.append(warped)
        set_progress(conn, job["id"], 55)

        # VRT over the set. Input order is sourceKeys order and
        # gdalbuildvrt gives priority to files LATER in the list, so
        # where images overlap the newest addition wins; -resolution
        # highest keeps the finest source's detail in mixed-res sets.
        vrt = work / "mosaic.vrt"
        run(
            ["gdalbuildvrt", "-resolution", "highest", str(vrt)]
            + [str(p) for p in vrt_inputs],
            work,
            conn=conn,
            job_id=job["id"],
            timeout=MOSAIC_TIMEOUT_SEC,
        )
        set_progress(conn, job["id"], 60)

        cog = work / "mosaic.tif"
        compression = (
            ["-co", "COMPRESS=JPEG", "-co", "QUALITY=85"]
            if photo
            else ["-co", "COMPRESS=DEFLATE", "-co", "PREDICTOR=2"]
        )
        run_with_disk_watchdog(
            [
                "gdal_translate",
                "-of", "COG",
                *compression,
                "-co", "BLOCKSIZE=512",
                "-co", "BIGTIFF=IF_SAFER",
                "-co", "RESAMPLING=BILINEAR",
                str(vrt),
                str(cog),
            ],
            work,
            SCRATCH,
            SCRATCH_MIN_RESERVE_BYTES,
            MOSAIC_TIMEOUT_SEC,
            conn=conn,
            job_id=job["id"],
        )
        gdal_secs = int(time.time() - t_gdal0)
        if not cog.exists():
            raise RuntimeError("The mosaic produced no output file.")
        set_progress(conn, job["id"], 85)

        # Output metadata, mirroring the single-file finalize path.
        bbox = wgs84_bbox(cog)
        max_zoom = None
        try:
            from osgeo import gdal as _gdal

            _gdal.UseExceptions()
            ds = _gdal.Open(str(cog))
            res = abs(ds.GetGeoTransform()[1])
            if res > 0:
                max_zoom = max(
                    0, min(22, math.ceil(math.log2(156543.03392804062 / res)))
                )
        except Exception:
            max_zoom = None  # metadata only; never fail the job over it

        key = storage_key("item-tile-layer", job["org_id"])
        size = cog.stat().st_size
        total_secs = int(time.time() - t_start)
        # Baseline timing (#205 rule): one structured line per build
        # so operators can re-fit the MOSAIC_* cost coefficients.
        log(
            "MOSAIC_STATS "
            f"tiles={len(source_keys)} in_bytes={total_src} "
            f"out_bytes={size} photo={int(photo)} "
            f"download_secs={download_secs} gdal_secs={gdal_secs} "
            f"total_secs={total_secs}"
        )
        log(f"  uploading mosaic COG ({size} bytes) to {key}")
        transfer_file(s3, "upload", key, cog, job["id"])
        ledger_record(conn, key, job["org_id"], "item-tile-layer", size, job.get("target_item_id"))
        set_progress(conn, job["id"], 92)

        patch = {
            "version": 1,
            "format": "cog",
            "kind": "raster",
            "originalFormat": "geotiff",
            "storageKey": key,
            "storageUrl": f"/api/portal/storage/private/{key}",
            "sizeBytes": size,
            "uploadedAt": time.strftime(
                "%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()
            ),
            "cogStorageKey": key,
            "cogStorageUrl": f"/api/portal/storage/private/{key}",
            "cogSizeBytes": size,
            "processingState": "cog-ready",
            "tileType": "png",
            "tileUrl": f"cog:///api/portal/tile-layer/{item_id}/file",
        }
        if bbox:
            patch["bbox"] = bbox
            patch["centerLng"] = (bbox[0] + bbox[2]) / 2
            patch["centerLat"] = (bbox[1] + bbox[3]) / 2
        if max_zoom is not None:
            patch["maxZoom"] = max_zoom
            patch["minZoom"] = 0
            patch["centerZoom"] = max(0, max_zoom - 1)

        # Final stamp: patch only worker-owned keys, current state
        # re-read under the row lock (same clobber lesson as
        # copc-build). The pyramid fields are REMOVED, not patched:
        # a stale pmtilesStorageKey would keep serving the old
        # imagery from the bare endpoint until the new pyramid
        # lands, which is exactly the wrong bytes under a stamped
        # URL. Removing them puts the item in the plain cog-bridge
        # state the pyramid worker already knows how to pick up.
        with conn.cursor() as cur:
            cur.execute(
                "SELECT data_json FROM item WHERE id = %s FOR UPDATE",
                (item_id,),
            )
            row = cur.fetchone()
            current = (
                row[0] if row is not None and isinstance(row[0], dict) else {}
            )
            stale_keys = [
                current.get("pmtilesStorageKey"),
                current.get("cogStorageKey"),
                current.get("storageKey"),
            ]
            if not current.get("fileName"):
                patch["fileName"] = f"mosaic-{len(source_keys)}-images.tif"
            cur.execute(
                """
                UPDATE item
                SET data_json = (data_json
                        - 'processingError' - 'pmtilesStorageKey'
                        - 'pmtilesStorageUrl' - 'pmtilesSizeBytes'
                        - 'tilingError' - 'tilingProgress'
                        - 'tilingStartedAt' - 'tilingCompletedAt'
                        - 'tilingAttempts') || %s::jsonb,
                    updated_at = now()
                WHERE id = %s
                """,
                (json.dumps(patch), item_id),
            )
        conn.commit()

        # Superseded files: the old baked mosaic / single-file COG
        # and its pyramid. Never delete a retained source or the
        # file just written.
        keep = set(source_keys) | {key}
        for stale in stale_keys:
            if stale and stale not in keep:
                try:
                    s3.delete_object(Bucket=BUCKET, Key=stale)
                    ledger_deleted(conn, stale, job["org_id"])
                except Exception as err:
                    log(f"  warn: could not delete superseded {stale}: {err}")
    except Exception as exc:
        msg = str(exc)
        low = msg.lower()
        user_facing = any(
            kw in low
            for kw in (
                "working space",
                "protect the disk",
                "a source image is missing",
                "produced no output",
                "could not be read as a raster",
                "no map coordinates",
            )
        )
        if isinstance(exc, JobCancelled):
            user_facing = True
            msg = (
                "You cancelled this mosaic before it finished. The "
                "source images are kept, so you can run the build "
                "again anytime."
            )
        try:
            conn.rollback()
        except Exception:
            pass
        try:
            merge_item_data(
                conn,
                item_id,
                {
                    "processingState": "failed",
                    "processingError": (
                        msg[:400]
                        if user_facing
                        else (
                            "The images could not be combined. Check that "
                            "they are georeferenced rasters (GeoTIFF / JP2) "
                            "with valid coordinate systems."
                        )
                    ),
                },
            )
        except Exception:
            conn.rollback()
        raise
    finally:
        shutil.rmtree(work, ignore_errors=True)


HANDLERS = {
    "hillshade": do_hillshade,
    "elevation": do_elevation,
    "viewshed": do_viewshed,
    "contours": do_contours,
    "zonal-stats": do_zonal_stats,
    "steepness": do_steepness,
    "heightmap": do_heightmap,
    "colorize": do_colorize,
    "sam-embed": do_sam_embed,
    "copc-build": do_copc_build,
    "imagery-mosaic": do_imagery_mosaic,
}


def tenancy_config_error() -> str | None:
    """A reason this worker must not start, or None.

    The same rules as portal-api's tenancy.ts: GRATIS_TENANCY is unset,
    "single" or "multi" (a typo like "mutli" would otherwise run the worker
    without per-org turns and caps), and the hosted-only settings
    (SYSTEM_DATABASE_URL, CLOUD_BASE_DOMAIN) are not set while the mode is
    single, which usually means this service missed GRATIS_TENANCY=multi.
    """
    raw = os.environ.get("GRATIS_TENANCY", "")
    mode = raw.strip().lower()
    if mode not in ("", "single", "multi"):
        return f'GRATIS_TENANCY is "{raw}". It must be "single" or "multi", or left unset.'
    if mode == "multi":
        if os.environ.get("SYSTEM_DATABASE_URL", "").strip():
            return None
        return (
            "GRATIS_TENANCY is multi but SYSTEM_DATABASE_URL is empty. "
            "The worker would run on the restricted app login and could not "
            "see other orgs' jobs. Set SYSTEM_DATABASE_URL."
        )
    stray = [
        k for k in ("SYSTEM_DATABASE_URL", "CLOUD_BASE_DOMAIN")
        if os.environ.get(k, "").strip()
    ]
    if stray:
        return (
            f"{', '.join(stray)} set but GRATIS_TENANCY is not 'multi'. "
            "Set GRATIS_TENANCY=multi to match portal-api, or remove them."
        )
    return None


def main() -> None:
    log(f"pointcloud-worker starting (poll every {POLL_SECONDS}s)")
    problem = tenancy_config_error()
    if problem:
        log(f"refusing to start: {problem}")
        sys.exit(1)
    while True:
        try:
            conn = db_connect()
            break
        except Exception as err:
            log(f"db not ready: {err}; retrying")
            time.sleep(5)
    # A restart mid-job skipped every handler's finally; sweep the
    # leftovers before taking new work so a crash loop can never
    # ratchet the scratch volume toward full (#206).
    reclaimed = reclaim_abandoned_scratch(conn)
    if reclaimed:
        log(f"scratch reclaim: {reclaimed} abandoned dir(s) removed")
    s3 = s3_client()
    last_reclaim = time.monotonic()
    while True:
        try:
            job = claim_job(conn)
            if job is None:
                # Sweep again while idle. At startup the job a restart
                # just interrupted still has a fresh heartbeat, so its
                # dir was kept, and nothing swept until the next restart.
                if time.monotonic() - last_reclaim > RECLAIM_EVERY_SECONDS:
                    last_reclaim = time.monotonic()
                    reclaim_abandoned_scratch(conn)
                time.sleep(POLL_SECONDS)
                continue
            kind = job["kind"]
            global _current_job_id
            _current_job_id = str(job["id"])
            log(f"job {job['id']}: {kind}")
            handler = HANDLERS.get(kind)
            if handler is None:
                finish_job(
                    conn,
                    job["id"],
                    f"This worker does not understand job kind '{kind}'.",
                    job.get("claim_token"),
                )
                continue
            try:
                outcome = handler(conn, s3, job)
                if outcome == "handoff":
                    # The handler moved the job into a state another
                    # worker owns (e.g. contours -> 'ingest' for the
                    # API-side bridge). Do not mark it done.
                    log(f"job {job['id']}: handed off")
                else:
                    finish_job(conn, job["id"], None, job.get("claim_token"))
                    log(f"job {job['id']}: done")
            except JobLost:
                conn.rollback()
                log(f"job {job['id']}: lost the claim; not publishing a result")
            except JobCancelled:
                # Before the generic handler on purpose (it IS an
                # Exception): a user cancel is a clean stop, not a
                # failure. The heartbeat that noticed the cancel
                # already killed the active tool; the handler's
                # finally already removed its scratch dir. Mark the
                # row cancelled and leave the husk item a plain
                # explanation instead of an eternal spinner
                # (copc-build stamps its own tailored note in its
                # handler, same as its failure path).
                conn.rollback()
                log(f"job {job['id']}: cancelled by user")
                settle_cancelled(conn, job)
            except Exception as err:
                conn.rollback()
                log(f"job {job['id']}: FAILED\n{traceback.format_exc()}")
                settle_failed(conn, job, str(err))
            finally:
                _current_job_id = None
                forget_lease(str(job["id"]))
        except psycopg2.Error:
            log("db connection lost; reconnecting")
            time.sleep(5)
            try:
                conn.close()
            except Exception:
                pass
            while True:
                try:
                    conn = db_connect()
                    break
                except Exception as err:
                    log(f"db not ready: {err}; retrying")
                    time.sleep(5)


if __name__ == "__main__":
    sys.exit(main())
