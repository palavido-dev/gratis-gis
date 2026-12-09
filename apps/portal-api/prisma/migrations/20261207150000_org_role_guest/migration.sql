-- A guest is a member of the host organization with a limited role
-- (guest-role-design.md). Self-hosted installs get the value and never
-- use it.
ALTER TYPE "OrgRole" ADD VALUE IF NOT EXISTS 'guest';
