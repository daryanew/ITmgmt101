-- Restricts the public Supabase Data API roles (anon, authenticated) from the
-- application's internal tables. Run ONLY against the development database,
-- and only after review/approval. Rollback: rollback-secure-data-api.sql.
--
-- The app connects as `postgres` (table owner, BYPASSRLS), so Prisma is not affected.

BEGIN;

-- 1. Enable Row Level Security. No policies are created, so roles subject to
--    RLS (anon, authenticated) can see no rows at all.
ALTER TABLE public."User"        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."AuthSession" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."AuditEvent"  ENABLE ROW LEVEL SECURITY;

-- 2. Remove every table privilege from the public Data API roles
--    (currently TRUNCATE, REFERENCES, TRIGGER, MAINTAIN).
REVOKE ALL ON TABLE public."User", public."AuthSession", public."AuditEvent"
  FROM anon, authenticated;

-- 3. Tables created later by `postgres` in schema public (e.g. via prisma db push)
--    will no longer receive privileges for anon/authenticated automatically.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM anon, authenticated;

COMMIT;
