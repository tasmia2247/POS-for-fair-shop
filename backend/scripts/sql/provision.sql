-- Provisions the POS database and its roles. Run by scripts/provision-db.mjs as a
-- PostgreSQL superuser; idempotent, safe to re-run. Contains no secrets: role names and
-- SCRAM password verifiers arrive through environment variables.
--
--   owner role  : owns the database objects; used only for migrations, backup and restore
--   runtime role: what the API connects as; can read/write rows but cannot change the
--                 schema, so it cannot drop the integrity triggers or constraints
--   test role   : (optional) may create throw-away databases for the automated tests
\set ON_ERROR_STOP on
-- Optional values default to empty (an empty environment variable counts as unset on Windows).
\set test_role ''
\set test_verifier ''
\getenv db_name AFPS_DB_NAME
\getenv owner AFPS_OWNER
\getenv owner_verifier AFPS_OWNER_VERIFIER
\getenv app AFPS_APP
\getenv app_verifier AFPS_APP_VERIFIER
\getenv test_role AFPS_TEST_ROLE
\getenv test_verifier AFPS_TEST_VERIFIER

-- ---- roles (no cluster-level privileges) ------------------------------------
SELECT format('CREATE ROLE %I', :'owner') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'owner') \gexec
SELECT format('ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', :'owner', :'owner_verifier') \gexec

SELECT format('CREATE ROLE %I', :'app') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app') \gexec
SELECT format('ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', :'app', :'app_verifier') \gexec

SELECT (:'test_role' <> '') AS with_test_role \gset
\if :with_test_role
  SELECT format('CREATE ROLE %I', :'test_role') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'test_role') \gexec
  SELECT format('ALTER ROLE %I WITH LOGIN NOSUPERUSER CREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', :'test_role', :'test_verifier') \gexec
\endif

-- ---- database -----------------------------------------------------------------
SELECT format('CREATE DATABASE %I OWNER %I TEMPLATE template0 ENCODING ''UTF8''', :'db_name', :'owner')
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db_name') \gexec

-- An existing database must already belong to the owner role; never take over someone else's.
SELECT pg_get_userbyid(datdba) = :'owner' AS owned FROM pg_database WHERE datname = :'db_name' \gset
\if :owned
\else
  DO $$ BEGIN RAISE EXCEPTION 'The database already exists but is not owned by the POS owner role. Nothing was changed in it.'; END $$;
\endif

-- Only the two POS roles may connect to it.
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db_name') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'db_name', :'app') \gexec

\connect :db_name

-- ---- privileges inside the database ---------------------------------------------
REVOKE ALL ON SCHEMA public FROM PUBLIC;
SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'app') \gexec
-- Tables the owner creates later (migrations, restore) are readable/writable by the runtime role…
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', :'owner', :'app') \gexec
-- …and so are any that already exist (re-run on a populated database).
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', :'app') \gexec

\echo 'Provisioning complete.'
SELECT r.rolname AS role, r.rolsuper AS superuser, r.rolcreatedb AS createdb, r.rolcreaterole AS createrole, r.rolcanlogin AS login
  FROM pg_roles r WHERE r.rolname IN (:'owner', :'app', NULLIF(:'test_role', '')) ORDER BY 1;
SELECT current_database() AS database, pg_get_userbyid(datdba) AS owner, pg_encoding_to_char(encoding) AS encoding, datcollate AS collation
  FROM pg_database WHERE datname = current_database();
