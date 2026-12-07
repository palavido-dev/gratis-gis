-- Which organizations does this login belong to. The switcher, the
-- shared address's list and the e-mailed finder all need to read member
-- rows of every organization for one person, which the user table's
-- policy (own organization only) does not allow.
--
-- This is the one narrow way to do it: one login subject in, the slug
-- and display name of each organization where that login has a working
-- member row out. No role, no e-mail, no member id. Organizations that
-- are being set up or deleted are left out. Nothing for a connection
-- that was never stamped, and nothing for an empty subject. Callers pass
-- only the subject of a verified token.
CREATE OR REPLACE FUNCTION gg_memberships_for_subject(p_subject text)
  RETURNS TABLE (slug text, name text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT o.slug, o.name
      FROM "user" u
      JOIN organization o ON o.id = u.org_id
     WHERE u.subject = p_subject
       AND p_subject <> ''
       AND u.deleted_at IS NULL
       AND u.disabled_at IS NULL
       AND o.state::text IN ('active', 'trial', 'read_only', 'suspended')
       AND (SELECT gg_ctx()) <> 'none'
     ORDER BY o.name, o.slug
     LIMIT 50
  $$;
