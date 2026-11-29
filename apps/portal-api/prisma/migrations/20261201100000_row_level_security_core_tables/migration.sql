-- Row-level security on item, group, user and organization (RB-06
-- step 6). Step 5 locked the other org tables and left these four,
-- because each needs a rule beyond "your own org":
--
--   item          your org's rows, plus another org's PUBLIC items
--                 (not in the trash) for any caller that carries a
--                 stamp. Writes: your org only.
--   group         the same shape, for public groups.
--   user          your org only.
--   organization  your own row only. A public page that must find an
--                 org by its slug uses gg_org_by_slug(), which hands
--                 back the public fields of that one row.
--
-- The public branch also requires a stamp (gg_ctx() <> 'none'), so a
-- connection that was never stamped sees no public rows either: a
-- missing context gives zero rows, the same as on every other table.
--
-- As in step 5 there is no FORCE, so the table owner and every
-- self-hosted install (which connects as the owner) are unaffected.
-- The lock takes effect only for the restricted app login that
-- create-db-roles.sh makes for hosted installs (GRATIS_TENANCY=multi).

-- item ---------------------------------------------------------------
ALTER TABLE "item" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "item_read" ON "item" FOR SELECT
  USING (
    org_id = (SELECT gg_org_id())
    OR (access = 'public' AND deleted_at IS NULL AND (SELECT gg_ctx()) <> 'none')
  );
CREATE POLICY "item_insert" ON "item" FOR INSERT
  WITH CHECK (org_id = (SELECT gg_org_id()));
CREATE POLICY "item_update" ON "item" FOR UPDATE
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
CREATE POLICY "item_delete" ON "item" FOR DELETE
  USING (org_id = (SELECT gg_org_id()));

-- The public branch scans for public rows of every org. Without this
-- index the policy costs a scan of the table on a search or a list.
CREATE INDEX "item_org_public_idx" ON "item" ("org_id")
  WHERE access = 'public' AND deleted_at IS NULL;

-- group --------------------------------------------------------------
ALTER TABLE "group" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "group_read" ON "group" FOR SELECT
  USING (
    org_id = (SELECT gg_org_id())
    OR (access = 'public' AND deleted_at IS NULL AND (SELECT gg_ctx()) <> 'none')
  );
CREATE POLICY "group_insert" ON "group" FOR INSERT
  WITH CHECK (org_id = (SELECT gg_org_id()));
CREATE POLICY "group_update" ON "group" FOR UPDATE
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
CREATE POLICY "group_delete" ON "group" FOR DELETE
  USING (org_id = (SELECT gg_org_id()));

-- user ---------------------------------------------------------------
ALTER TABLE "user" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "user_org" ON "user"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

-- organization -------------------------------------------------------
-- Read and change your own row. Creating and deleting an org is
-- operator work, which runs on the system login (it skips the lock).
ALTER TABLE "organization" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "organization_read" ON "organization" FOR SELECT
  USING (id = (SELECT gg_org_id()));
CREATE POLICY "organization_update" ON "organization" FOR UPDATE
  USING (id = (SELECT gg_org_id()))
  WITH CHECK (id = (SELECT gg_org_id()));

-- The public fields of one organization, found by its slug or its id,
-- for pages an anonymous visitor or another org's member opens (a
-- landing page, a public catalog, the state check of a public list).
-- Each runs with its owner's rights, so each is a way past the
-- organization policy: it takes one value, returns at most one row,
-- names the columns it hands back, and answers nothing to a connection
-- that was never stamped.
CREATE OR REPLACE FUNCTION gg_org_by_slug(p_slug text)
  RETURNS TABLE (
    id uuid,
    slug text,
    name text,
    state text,
    landing_title text,
    landing_subtitle text,
    landing_hero_image_url text,
    landing_show_public_items boolean,
    landing_featured_item_ids uuid[],
    embed_origins text[]
  )
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT o.id, o.slug, o.name, o.state::text, o.landing_title, o.landing_subtitle,
           o.landing_hero_image_url, o.landing_show_public_items, o.landing_featured_item_ids,
           o.embed_origins
      FROM organization o
     WHERE o.slug = p_slug
       AND (SELECT gg_ctx()) <> 'none'
     LIMIT 1
  $$;

CREATE OR REPLACE FUNCTION gg_org_by_id(p_id uuid)
  RETURNS TABLE (
    id uuid,
    slug text,
    name text,
    state text,
    landing_title text,
    landing_subtitle text,
    landing_hero_image_url text,
    landing_show_public_items boolean,
    landing_featured_item_ids uuid[],
    embed_origins text[]
  )
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT o.id, o.slug, o.name, o.state::text, o.landing_title, o.landing_subtitle,
           o.landing_hero_image_url, o.landing_show_public_items, o.landing_featured_item_ids,
           o.embed_origins
      FROM organization o
     WHERE o.id = p_id
       AND (SELECT gg_ctx()) <> 'none'
     LIMIT 1
  $$;

-- Who made a public item, and which org it belongs to, for the people
-- who may read the item. A public record, a citation and the public
-- item page name the owner and the org; the user and organization
-- tables show a caller only its own org, so those names would
-- otherwise vanish from every page that crosses an org. Takes item ids,
-- answers only for items that are public and not in the trash, and
-- names the columns: no email, no role, no other row of either table.
-- Nothing for a connection that was never stamped.
CREATE OR REPLACE FUNCTION gg_public_item_credits(p_item_ids uuid[])
  RETURNS TABLE (
    item_id uuid,
    owner_id uuid,
    owner_username text,
    owner_full_name text,
    owner_avatar_url text,
    org_name text
  )
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT i.id, u.id, u.username, u.full_name, u.avatar_url, o.name
      FROM item i
      JOIN "user" u ON u.id = i.owner_id
      JOIN organization o ON o.id = i.org_id
     WHERE i.id = ANY (p_item_ids)
       AND i.access = 'public'
       AND i.deleted_at IS NULL
       AND (SELECT gg_ctx()) <> 'none'
  $$;
