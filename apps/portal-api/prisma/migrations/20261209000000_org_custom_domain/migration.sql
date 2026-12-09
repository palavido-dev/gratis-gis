-- Hand-written, in the style of the surrounding migrations.
--
-- An organization's own web address (for example maps.example.org),
-- pointed at the service by the org's own DNS. See the OrgCustomDomain
-- model.
--
-- Who may hold a name: any org may have a pending claim on any name
-- (it proves nothing and routes nothing), but only ONE org can hold the
-- name as verified or active. The partial unique index enforces that, so
-- a pending claim can never squat on a name another org owns: whoever
-- proves control of the DNS first wins, and the other claim fails its
-- check. One claim per (org, hostname).

CREATE TABLE IF NOT EXISTS "org_custom_domain" (
  "id"              UUID         NOT NULL DEFAULT gen_random_uuid(),
  "org_id"          UUID         NOT NULL,
  "hostname"        TEXT         NOT NULL,
  "state"           TEXT         NOT NULL DEFAULT 'pending',
  "verify_token"    TEXT         NOT NULL,
  "last_checked_at" TIMESTAMPTZ(6),
  "last_error"      TEXT,
  "verified_at"     TIMESTAMPTZ(6),
  "created_at"      TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "org_custom_domain_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "org_custom_domain_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "org_custom_domain_state_check"
    CHECK ("state" IN ('pending', 'verified', 'active', 'failed')),
  CONSTRAINT "org_custom_domain_host_shape_check"
    CHECK ("hostname" = lower("hostname")
       AND "hostname" ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
       AND length("hostname") <= 253)
);
CREATE UNIQUE INDEX IF NOT EXISTS "org_custom_domain_org_id_hostname_key"
  ON "org_custom_domain" ("org_id", "hostname");
CREATE UNIQUE INDEX IF NOT EXISTS "org_custom_domain_one_owner"
  ON "org_custom_domain" ("hostname") WHERE "state" IN ('verified', 'active');
CREATE INDEX IF NOT EXISTS "org_custom_domain_hostname_idx" ON "org_custom_domain" ("hostname");

-- Row-level security, as for every org table.
ALTER TABLE "org_custom_domain" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "org_custom_domain_org" ON "org_custom_domain"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

-- Which organization answers at this hostname. The request router and
-- the certificate check have no org yet (the address is how they find
-- it), so they cannot read the table through its policy. This is the
-- one narrow way: one hostname in, at most one row out (org id, slug,
-- state of the org), and only when the domain has passed its DNS check
-- (verified or active). A pending or failed claim answers nothing, so
-- an unproven name never routes. Nothing for a connection that was
-- never stamped.
CREATE OR REPLACE FUNCTION gg_org_for_custom_host(p_host text)
  RETURNS TABLE (org_id uuid, slug text, state text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT o.id, o.slug, o.state::text
      FROM org_custom_domain d
      JOIN organization o ON o.id = d.org_id
     WHERE d.hostname = lower(p_host)
       AND p_host <> ''
       AND d.state IN ('verified', 'active')
       AND (SELECT gg_ctx()) <> 'none'
     LIMIT 1
  $$;
