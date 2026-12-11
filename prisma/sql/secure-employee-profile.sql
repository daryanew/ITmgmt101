-- Restricts the public Supabase Data API roles (anon, authenticated) from the
-- EmployeeProfile table. Run ONLY against the development database, after
-- `prisma db push` has created the table, and only after review/approval.
-- Rollback: rollback-secure-employee-profile.sql. Then run: npm run db:verify-security

BEGIN;

-- RLS without policies: Data API roles see no rows.
-- Prisma connects as postgres (table owner, BYPASSRLS) and is not affected.
ALTER TABLE public."EmployeeProfile" ENABLE ROW LEVEL SECURITY;

-- Defense in depth: the earlier default-privileges change already grants
-- nothing to these roles on new tables, but revoke explicitly anyway.
REVOKE ALL ON TABLE public."EmployeeProfile" FROM anon, authenticated;

COMMIT;
