-- Restricts the public Supabase Data API roles (anon, authenticated) from the
-- Assignment table (added to main by the Team & assignments module).
-- Run ONLY after `prisma db push` has created the table, and only after
-- review/approval: first on the personal development database, then (team
-- leader) on the shared team development project.
-- Rollback: rollback-secure-assignment.sql. Then run: npm run db:verify-security

BEGIN;

-- RLS without policies: Data API roles see no rows.
-- Prisma connects as postgres (table owner, BYPASSRLS) and is not affected.
ALTER TABLE public."Assignment" ENABLE ROW LEVEL SECURITY;

-- Defense in depth: the earlier default-privileges change already grants
-- nothing to these roles on new tables, but revoke explicitly anyway.
REVOKE ALL ON TABLE public."Assignment" FROM anon, authenticated;

COMMIT;
