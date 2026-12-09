-- Feature search table: one shared trigram index for attribute search,
-- in place of one partial index per layer and field on `observation`.
--
-- Why. The old design built `CREATE INDEX ... WHERE scope = '<layer>'` on
-- the shared, partitioned `observation` table for every searchable field.
-- A build scans every partition and takes a lock that stalls feature
-- writes for every org while it runs, and each of those indexes exists on
-- every partition for good, so the index count grows with layers x fields
-- x months. This migration moves search onto a separate, plain table:
--
--   feature_search_field(scope, field, ready_at)   which fields are searchable
--   feature_search(scope, entity, field, value, ...)  the latest value of each
--
-- with ONE GIN index (scope, value gin_trgm_ops). Turning a field on or
-- off is rows, not DDL, and takes no lock that blocks a writer.
--
-- Kept in step by a row trigger on `observation`, the same way
-- feature_oid is, so every write path is covered: portal edits, the field
-- apps, imports (COPY fires row triggers), anything run by hand. A scope
-- with no registered field costs one indexed lookup.
--
-- The search query still re-checks every candidate against the layer's true
-- latest row, so this table only has to be a SUPERSET of the matches. A row
-- that is a little stale can cost a wasted re-check, never a wrong result.
-- The trigger and the backfill are written so a match is never MISSING.
--
-- No org_id column and no row policy, like feature_oid: the table is keyed
-- by the layer scope, every read is by a scope the caller was already
-- checked for, and `observation` itself has no policy. The app and system
-- roles get access from the default privileges in create-db-roles.sh.

CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS btree_gin;

CREATE TABLE feature_search_field (
  scope    TEXT        NOT NULL,
  field    TEXT        NOT NULL,
  -- Null while the first fill runs. Search only uses the table once this
  -- is set for every field it asks about.
  ready_at TIMESTAMPTZ,
  CONSTRAINT feature_search_field_pkey PRIMARY KEY (scope, field)
);

CREATE TABLE feature_search (
  scope      TEXT        NOT NULL,
  entity     UUID        NOT NULL,
  field      TEXT        NOT NULL,
  value      TEXT        NOT NULL,
  -- The version this value came from. A write only replaces the row when
  -- its version is the same or newer, so out-of-order inserts cannot make
  -- an old value win.
  valid_from TIMESTAMPTZ NOT NULL,
  tx_time    TIMESTAMPTZ NOT NULL,
  CONSTRAINT feature_search_pkey PRIMARY KEY (scope, entity, field)
);

-- Statistics matter here: right after a big fill the planner has none and
-- may choose the primary key and filter the whole layer. Analyze early.
ALTER TABLE feature_search SET (autovacuum_analyze_scale_factor = 0.02);

-- scope = x AND value ILIKE '%y%' is one index probe. Needs btree_gin for
-- the scope column.
CREATE INDEX feature_search_value_trgm_idx
  ON feature_search USING gin (scope, value gin_trgm_ops);

-- Keep feature_search in step with every observation insert.
--
-- Runs as the inserting role, which therefore needs rights on both tables
-- (it has them: default privileges). The newest version of an entity wins:
-- ordered by (valid_from, tx_time), the same keys the current-state reads
-- use before their id tiebreak.
CREATE OR REPLACE FUNCTION observation_sync_feature_search() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  f record;
  v text;
BEGIN
  FOR f IN SELECT field FROM feature_search_field WHERE scope = NEW.scope LOOP
    v := CASE WHEN NEW.kind = 'delete' THEN NULL ELSE NEW.attrs ->> f.field END;
    IF v IS NULL THEN
      -- A tombstone, or the field is now empty: drop the stored value,
      -- unless a newer version already replaced it.
      DELETE FROM feature_search
       WHERE scope = NEW.scope AND entity = NEW.entity AND field = f.field
         AND (valid_from, tx_time) <= (NEW.valid_from, NEW.tx_time);
    ELSE
      INSERT INTO feature_search AS fs (scope, entity, field, value, valid_from, tx_time)
      VALUES (NEW.scope, NEW.entity, f.field, v, NEW.valid_from, NEW.tx_time)
      ON CONFLICT (scope, entity, field) DO UPDATE
        SET value = EXCLUDED.value,
            valid_from = EXCLUDED.valid_from,
            tx_time = EXCLUDED.tx_time
        WHERE (fs.valid_from, fs.tx_time) <= (EXCLUDED.valid_from, EXCLUDED.tx_time);
    END IF;
  END LOOP;
  RETURN NULL;
END
$$;

-- A row trigger on the partitioned parent is cloned onto every partition,
-- present and future (pg_partman included).
DROP TRIGGER IF EXISTS observation_sync_feature_search ON observation;
CREATE TRIGGER observation_sync_feature_search
  AFTER INSERT ON observation
  FOR EACH ROW
  WHEN (NEW.scope LIKE 'data_layer:%')
  EXECUTE FUNCTION observation_sync_feature_search();
