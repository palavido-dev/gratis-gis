-- Sign-in methods: provider groups mapped to portal roles (#1032).
-- One JSON object per organization, keyed by sign-in method alias:
-- { "<alias>": { "claim": "groups", "defaultRole": "viewer",
--   "adminConfirmed": false, "mappings": [{ "group": "...", "role": "..." }] } }
-- Null means no mapping: every sign-in keeps the role the provider
-- connection gives. The column sits on the organization row the sign-in
-- already reads, so no new table and no new policy.
ALTER TABLE "organization" ADD COLUMN "idp_group_mappings" JSONB;
