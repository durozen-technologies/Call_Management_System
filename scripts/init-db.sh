#!/bin/sh
set -eu

DB_HOST="${DB_HOST:-staging-db}"
DB_PORT="${DB_PORT:-5432}"
DB_NAME="${DB_NAME:-ai_call_staging}"
SUPER_ADMIN_EMAIL="${SUPER_ADMIN_EMAIL:-founder@durozen.in}"

echo "=== [1/6] Waiting for PostgreSQL at ${DB_HOST}:${DB_PORT} ==="
export PGPASSWORD="${POSTGRES_PASSWORD}"

until pg_isready -h "${DB_HOST}" -p "${DB_PORT}" -U postgres; do
  echo "Database is not ready yet, sleeping 2s..."
  sleep 2
done

echo "=== [2/6] Setting up required cluster roles ==="
psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U postgres -d postgres -v ON_ERROR_STOP=1 << 'EOF'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_call_app') THEN
    CREATE ROLE ai_call_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_call_platform') THEN
    CREATE ROLE ai_call_platform NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'm1s_lookup_owner') THEN
    CREATE ROLE m1s_lookup_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION BYPASSRLS;
  END IF;
END $$;
EOF

psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U postgres -d postgres -v ON_ERROR_STOP=1 \
     -v db_app_pw="${DB_APP_PASSWORD}" \
     -v db_plat_pw="${DB_PLATFORM_PASSWORD}" << 'EOF'
SELECT set_config('init.app_pw', :'db_app_pw', false),
       set_config('init.plat_pw', :'db_plat_pw', false);

DO $$
DECLARE
  v_app_pw text := current_setting('init.app_pw');
  v_plat_pw text := current_setting('init.plat_pw');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'm1s_migrator') THEN
    EXECUTE format('CREATE ROLE m1s_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS PASSWORD %L', v_app_pw);
  ELSE
    EXECUTE format('ALTER ROLE m1s_migrator NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS PASSWORD %L', v_app_pw);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'm1s_app') THEN
    EXECUTE format('CREATE ROLE m1s_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT NOBYPASSRLS PASSWORD %L', v_app_pw);
  ELSE
    EXECUTE format('ALTER ROLE m1s_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT NOBYPASSRLS PASSWORD %L', v_app_pw);
  END IF;
  GRANT ai_call_app TO m1s_app WITH INHERIT TRUE, SET TRUE;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'm1s_platform') THEN
    EXECUTE format('CREATE ROLE m1s_platform LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS INHERIT CONNECTION LIMIT 5 PASSWORD %L', v_plat_pw);
  ELSE
    EXECUTE format('ALTER ROLE m1s_platform NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS INHERIT CONNECTION LIMIT 5 PASSWORD %L', v_plat_pw);
  END IF;
  GRANT ai_call_platform TO m1s_platform WITH INHERIT TRUE, SET FALSE;
END $$;
EOF

echo "=== [3/6] Ensuring database ${DB_NAME} exists and normalizing ownership ==="
DB_EXISTS=$(psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U postgres -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '${DB_NAME}'")
if [ "$DB_EXISTS" != "1" ]; then
  echo "Creating database ${DB_NAME}..."
  psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U postgres -d postgres -v ON_ERROR_STOP=1 \
       -c "CREATE DATABASE \"${DB_NAME}\" WITH OWNER = m1s_migrator TEMPLATE = template0 ENCODING = 'UTF8';"
else
  psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U postgres -d postgres -v ON_ERROR_STOP=1 \
       -c "ALTER DATABASE \"${DB_NAME}\" OWNER TO m1s_migrator;"
fi

psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U postgres -d postgres -v ON_ERROR_STOP=1 << EOF
REVOKE ALL ON DATABASE "${DB_NAME}" FROM PUBLIC;
REVOKE ALL ON DATABASE "${DB_NAME}" FROM m1s_app, m1s_platform;
GRANT CONNECT ON DATABASE "${DB_NAME}" TO m1s_app, m1s_platform;
GRANT ALL ON DATABASE "${DB_NAME}" TO m1s_migrator;
EOF

# If a prior run created public objects as postgres, transfer ownership to m1s_migrator
# so least-privilege migrations (018-022) and SECURITY DEFINER functions execute as the migration owner.
psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U postgres -d "${DB_NAME}" -v ON_ERROR_STOP=1 << 'EOF'
GRANT USAGE, CREATE ON SCHEMA public TO m1s_migrator;

DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT c.relkind, format('%I.%I', n.nspname, c.relname) AS fqname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relowner = 'postgres'::regrole
      AND (
        c.relkind IN ('r', 'p', 'v', 'm')
        OR (
          c.relkind = 'S'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.objid = c.oid
              AND d.classid = 'pg_class'::regclass
              AND d.refclassid = 'pg_class'::regclass
              AND d.deptype IN ('a', 'i')
          )
        )
      )
    ORDER BY CASE WHEN c.relkind = 'S' THEN 1 ELSE 0 END, c.relname
  LOOP
    IF rec.relkind = 'S' THEN
      EXECUTE format('ALTER SEQUENCE %s OWNER TO m1s_migrator', rec.fqname);
    ELSE
      EXECUTE format('ALTER TABLE %s OWNER TO m1s_migrator', rec.fqname);
    END IF;
  END LOOP;

  FOR rec IN
    SELECT p.prokind,
           format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proowner = 'postgres'::regrole
      AND p.proname <> 'auth_find_login_accounts'
  LOOP
    IF rec.prokind = 'p' THEN
      EXECUTE format('ALTER PROCEDURE %s OWNER TO m1s_migrator', rec.sig);
    ELSE
      EXECUTE format('ALTER FUNCTION %s OWNER TO m1s_migrator', rec.sig);
    END IF;
  END LOOP;
END $$;
EOF

echo "=== [4/6] Running schema migrations on ${DB_NAME} ==="
PGPASSWORD="${DB_APP_PASSWORD}" psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U m1s_migrator -d "${DB_NAME}" -v ON_ERROR_STOP=1 << 'EOF'
CREATE TABLE IF NOT EXISTS public._dokploy_migrations (
    filename VARCHAR(255) PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
EOF

for mig_file in $(find /app/database/migrations -name "*.sql" | sort); do
  fname=$(basename "$mig_file")
  already=$(PGPASSWORD="${DB_APP_PASSWORD}" psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U m1s_migrator -d "${DB_NAME}" -tAc "SELECT 1 FROM public._dokploy_migrations WHERE filename = '$fname'" 2>/dev/null || true)
  if [ "$already" != "1" ]; then
    # Migrations 016 and 017 temporarily disable FORCE ROW LEVEL SECURITY to backfill/cutover all tenant rows
    case "$fname" in
      016_*|017_*)
        mig_user="postgres"
        mig_pass="${POSTGRES_PASSWORD}"
        ;;
      *)
        mig_user="m1s_migrator"
        mig_pass="${DB_APP_PASSWORD}"
        ;;
    esac

    echo "Applying migration: $fname (as $mig_user)..."
    PGPASSWORD="$mig_pass" psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U "$mig_user" -d "${DB_NAME}" \
         --single-transaction \
         -v ON_ERROR_STOP=1 \
         -v expected_database="${DB_NAME}" \
         -v platform_login="m1s_platform" \
         -v target_database="${DB_NAME}" \
         -f "$mig_file"

    PGPASSWORD="${DB_APP_PASSWORD}" psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U m1s_migrator -d "${DB_NAME}" \
         -v ON_ERROR_STOP=1 \
         -c "INSERT INTO public._dokploy_migrations (filename) VALUES ('$fname');"
  else
    echo "Migration $fname already applied."
  fi
done

echo "=== [5/6] Ensuring reference roles and lookup permissions ==="
export PGPASSWORD="${POSTGRES_PASSWORD}"
psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U postgres -d "${DB_NAME}" -v ON_ERROR_STOP=1 << 'EOF'
INSERT INTO public.roles (role_code, role_name, description) VALUES
  ('SUPER_ADMIN', 'Super Admin', 'Platform administrator'),
  ('COMPANY_ADMIN', 'Company Admin / CEO', 'Organization administrator'),
  ('MANAGER', 'Manager / Team Leader', 'Team manager'),
  ('EMPLOYEE', 'Telecaller / Employee', 'Employee')
ON CONFLICT (role_code) DO NOTHING;

GRANT USAGE ON SCHEMA public TO m1s_lookup_owner;
GRANT SELECT (user_id, organization_id, status, password_hash, email, role_id) ON public.users TO m1s_lookup_owner;
GRANT SELECT (role_id, role_code) ON public.roles TO m1s_lookup_owner;
GRANT SELECT (organization_id, status, organization_code) ON public.organizations TO m1s_lookup_owner;
GRANT SELECT (user_id, employee_code) ON public.employees TO m1s_lookup_owner;
GRANT CREATE ON SCHEMA public TO m1s_lookup_owner;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'auth_find_login_accounts') THEN
    ALTER FUNCTION public.auth_find_login_accounts(text, text) OWNER TO m1s_lookup_owner;
  END IF;
END $$;
REVOKE CREATE ON SCHEMA public FROM m1s_lookup_owner;
EOF

echo "=== [6/6] Creating / Updating Super Admin user ${SUPER_ADMIN_EMAIL} ==="
psql -X -h "${DB_HOST}" -p "${DB_PORT}" -U postgres -d "${DB_NAME}" -v ON_ERROR_STOP=1 \
     -v sa_email="${SUPER_ADMIN_EMAIL}" \
     -v sa_hash="${SUPER_ADMIN_PASSWORD_HASH}" << 'EOF'
SELECT set_config('init.sa_email', :'sa_email', false),
       set_config('init.sa_hash', :'sa_hash', false);

DO $$
DECLARE
  v_email text := lower(btrim(current_setting('init.sa_email')));
  v_hash text := current_setting('init.sa_hash');
  v_role_id BIGINT;
  v_user_id BIGINT;
BEGIN
  SELECT role_id INTO v_role_id FROM public.roles WHERE role_code = 'SUPER_ADMIN';

  SELECT user_id INTO v_user_id FROM public.users WHERE lower(email) = v_email AND organization_id IS NULL;

  IF v_user_id IS NULL THEN
    INSERT INTO public.users (
      organization_id,
      role_id,
      full_name,
      email,
      password_hash,
      status
    ) VALUES (
      NULL,
      v_role_id,
      'Founder',
      v_email,
      v_hash,
      'active'
    );
    RAISE NOTICE 'Created Super Admin: %', v_email;
  ELSE
    UPDATE public.users
    SET password_hash = v_hash,
        status = 'active',
        role_id = v_role_id
    WHERE user_id = v_user_id;
    RAISE NOTICE 'Updated Super Admin password for: %', v_email;
  END IF;
END $$;
EOF

echo "=== Database initialization and Super Admin provisioning completed successfully! ==="
