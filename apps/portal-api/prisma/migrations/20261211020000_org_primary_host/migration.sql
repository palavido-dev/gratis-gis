-- The org's primary custom address, for the places that must name one
-- address per org (canonical links, sitemap, robots). One org id in,
-- at most one hostname out: the oldest verified or active custom domain
-- that is not failing its DNS check. Nothing for an unstamped connection.
CREATE OR REPLACE FUNCTION gg_org_primary_host(p_org uuid)
  RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT d.hostname
      FROM org_custom_domain d
     WHERE d.org_id = p_org
       AND d.state IN ('verified', 'active')
       AND d.failing_since IS NULL
       AND (SELECT gg_ctx()) <> 'none'
     ORDER BY d.verified_at ASC NULLS LAST, d.created_at ASC
     LIMIT 1
  $$;
