-- Per-org switch: may search engines list this org's open data pages.
-- Off by default. The two public lookups hand the new column back.
ALTER TABLE "organization" ADD COLUMN "search_indexing" BOOLEAN NOT NULL DEFAULT false;

DROP FUNCTION IF EXISTS gg_org_by_slug(text);
CREATE FUNCTION gg_org_by_slug(p_slug text)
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
    embed_origins text[],
    search_indexing boolean
  )
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT o.id, o.slug, o.name, o.state::text, o.landing_title, o.landing_subtitle,
           o.landing_hero_image_url, o.landing_show_public_items, o.landing_featured_item_ids,
           o.embed_origins, o.search_indexing
      FROM organization o
     WHERE o.slug = p_slug
       AND (SELECT gg_ctx()) <> 'none'
     LIMIT 1
  $$;

DROP FUNCTION IF EXISTS gg_org_by_id(uuid);
CREATE FUNCTION gg_org_by_id(p_id uuid)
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
    embed_origins text[],
    search_indexing boolean
  )
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT o.id, o.slug, o.name, o.state::text, o.landing_title, o.landing_subtitle,
           o.landing_hero_image_url, o.landing_show_public_items, o.landing_featured_item_ids,
           o.embed_origins, o.search_indexing
      FROM organization o
     WHERE o.id = p_id
       AND (SELECT gg_ctx()) <> 'none'
     LIMIT 1
  $$;
