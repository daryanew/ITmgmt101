-- Shared database: permission correction, run once BEFORE scheduling/001.
--
-- In the shared project anon and authenticated hold every privilege on the
-- application tables, and new tables would receive the same by default. RLS
-- blocks their row reads and writes, but not TRUNCATE. The application connects
-- as postgres (table owner) through Prisma and uses no Data API role.
--
-- Changes privileges only: no data, no schema. Unchanged: postgres,
-- service_role and the defaults of supabase_admin.

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'precondition failed: must run as postgres (current_user = %)', current_user;
  END IF;
END $$;

REVOKE ALL ON TABLE public."User", public."AuthSession", public."AuditEvent", public."Assignment", public."EmployeeProfile"
  FROM anon, authenticated, PUBLIC;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;

DO $$
DECLARE
  t text;
  r text;
BEGIN
  FOREACH t IN ARRAY ARRAY['User', 'AuthSession', 'AuditEvent', 'Assignment', 'EmployeeProfile'] LOOP
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF has_table_privilege(r, format('public.%I', t), 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
        RAISE EXCEPTION 'postcondition failed: % still has a privilege on %', r, t;
      END IF;
    END LOOP;
  END LOOP;
END $$;

COMMIT;
