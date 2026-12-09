-- Hand-written, in the style of the surrounding migrations.
--
-- Signing in on an org's own address (custom domain). The person signs
-- in at the org's address under the shared base domain, agrees on a
-- consent page, and is handed one single-use code bound to ONE verified
-- custom host of that org. The custom host redeems the code for a
-- server-side session row. Nothing issued by the identity provider is
-- ever stored on or accepted at a custom host.
--
-- Codes and sessions are kept only as hashes. Both tables are row-level
-- secured by org. Redeeming a code and looking a session up happen before
-- anyone is known, so they go through two narrow functions that check
-- everything in one statement: the host, the org, that the domain is
-- still verified, and that the member is still enabled.

CREATE TABLE IF NOT EXISTS "custom_login_code" (
  "id"          UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"      UUID NOT NULL,
  "member_id"   UUID NOT NULL,
  "hostname"    TEXT NOT NULL,
  "code_hash"   TEXT NOT NULL,
  "state_hash"  TEXT NOT NULL,
  "expires_at"  TIMESTAMPTZ(6) NOT NULL,
  "used_at"     TIMESTAMPTZ(6),
  "created_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "custom_login_code_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "custom_login_code_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "custom_login_code_member_id_fkey" FOREIGN KEY ("member_id")
    REFERENCES "user" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "custom_login_code_code_hash_key" ON "custom_login_code" ("code_hash");
CREATE INDEX IF NOT EXISTS "custom_login_code_expires_at_idx" ON "custom_login_code" ("expires_at");
CREATE INDEX IF NOT EXISTS "custom_login_code_member_id_idx" ON "custom_login_code" ("member_id");
CREATE INDEX IF NOT EXISTS "custom_login_code_org_id_idx" ON "custom_login_code" ("org_id");

CREATE TABLE IF NOT EXISTS "custom_session" (
  "id"                   UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"               UUID NOT NULL,
  "member_id"            UUID NOT NULL,
  "hostname"             TEXT NOT NULL,
  "token_hash"           TEXT NOT NULL,
  "created_at"           TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_seen_at"         TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at"           TIMESTAMPTZ(6) NOT NULL,
  "absolute_expires_at"  TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "custom_session_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "custom_session_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "custom_session_member_id_fkey" FOREIGN KEY ("member_id")
    REFERENCES "user" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "custom_session_token_hash_key" ON "custom_session" ("token_hash");
CREATE INDEX IF NOT EXISTS "custom_session_expires_at_idx" ON "custom_session" ("expires_at");
CREATE INDEX IF NOT EXISTS "custom_session_member_id_idx" ON "custom_session" ("member_id");
CREATE INDEX IF NOT EXISTS "custom_session_org_id_hostname_idx" ON "custom_session" ("org_id", "hostname");

ALTER TABLE "custom_login_code" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "custom_login_code_org" ON "custom_login_code"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
ALTER TABLE "custom_session" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "custom_session_org" ON "custom_session"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

-- Redeem one code and open a session, in ONE statement. The code must be
-- unused, unexpired, issued for this very host and this state, its domain
-- must still be verified or active for the code's org, and the member must
-- still be an enabled, undeleted member of that org. Any miss returns no
-- row and burns nothing. A successful redeem marks the code used and
-- inserts the session in the same statement, so a code cannot be used
-- twice even by two requests at once.
CREATE OR REPLACE FUNCTION gg_custom_login_redeem(
  p_code_hash text, p_state_hash text, p_host text, p_session_hash text,
  p_idle_seconds integer, p_absolute_seconds integer)
  RETURNS TABLE (org_id uuid, member_id uuid)
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    WITH c AS (
      UPDATE custom_login_code c
         SET used_at = now()
       WHERE c.code_hash = p_code_hash
         AND c.state_hash = p_state_hash
         AND c.hostname = lower(p_host)
         AND p_host <> ''
         AND c.used_at IS NULL
         AND c.expires_at > now()
         AND (SELECT gg_ctx()) <> 'none'
         AND EXISTS (
           SELECT 1 FROM org_custom_domain d
            WHERE d.org_id = c.org_id AND d.hostname = c.hostname
              AND d.state IN ('verified', 'active'))
         AND EXISTS (
           SELECT 1 FROM "user" u
            WHERE u.id = c.member_id AND u.org_id = c.org_id
              AND u.deleted_at IS NULL AND u.disabled_at IS NULL)
      RETURNING c.org_id, c.member_id, c.hostname
    ), s AS (
      INSERT INTO custom_session (org_id, member_id, hostname, token_hash, expires_at, absolute_expires_at)
      SELECT c.org_id, c.member_id, c.hostname, p_session_hash,
             now() + make_interval(secs => LEAST(p_idle_seconds, p_absolute_seconds)),
             now() + make_interval(secs => p_absolute_seconds)
        FROM c
      RETURNING org_id, member_id
    )
    SELECT s.org_id, s.member_id FROM s
  $$;

-- Who a session cookie belongs to at this host, or nothing. The host and
-- the host's org (both from the request router, never from the caller)
-- must match the stored session, the domain must still be verified for
-- that org, and the member must still be enabled. `stale` says the
-- sliding expiry is due to be pushed forward (gg_custom_session_touch).
CREATE OR REPLACE FUNCTION gg_custom_session_member(p_token_hash text, p_host text, p_org uuid)
  RETURNS TABLE (member_id uuid, stale boolean)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT s.member_id, (s.last_seen_at < now() - interval '5 minutes')
      FROM custom_session s
     WHERE s.token_hash = p_token_hash
       AND p_token_hash <> ''
       AND s.hostname = lower(p_host)
       AND s.org_id = p_org
       AND s.expires_at > now()
       AND s.absolute_expires_at > now()
       AND (SELECT gg_ctx()) <> 'none'
       AND EXISTS (
         SELECT 1 FROM org_custom_domain d
          WHERE d.org_id = s.org_id AND d.hostname = s.hostname
            AND d.state IN ('verified', 'active'))
       AND EXISTS (
         SELECT 1 FROM "user" u
          WHERE u.id = s.member_id AND u.org_id = s.org_id
            AND u.deleted_at IS NULL AND u.disabled_at IS NULL)
     LIMIT 1
  $$;

-- Pushes one live session's sliding expiry forward, never past its
-- absolute limit. Same checks on host and org; returns whether it did.
CREATE OR REPLACE FUNCTION gg_custom_session_touch(
  p_token_hash text, p_host text, p_org uuid, p_idle_seconds integer)
  RETURNS boolean
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    WITH t AS (
      UPDATE custom_session s
         SET last_seen_at = now(),
             expires_at = LEAST(now() + make_interval(secs => p_idle_seconds), s.absolute_expires_at)
       WHERE s.token_hash = p_token_hash
         AND p_token_hash <> ''
         AND s.hostname = lower(p_host)
         AND s.org_id = p_org
         AND s.expires_at > now()
         AND s.absolute_expires_at > now()
         AND (SELECT gg_ctx()) <> 'none'
      RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM t)
  $$;

REVOKE ALL ON FUNCTION gg_custom_login_redeem(text, text, text, text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION gg_custom_session_member(text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION gg_custom_session_touch(text, text, uuid, integer) FROM PUBLIC;
