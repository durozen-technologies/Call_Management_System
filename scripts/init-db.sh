#!/bin/sh
set -e

echo "=== [1/6] Waiting for PostgreSQL at ${DB_HOST:-staging-db}:${DB_PORT:-5432} ==="
export PGPASSWORD="${POSTGRES_PASSWORD}"

until pg_isready -h "${DB_HOST:-staging-db}" -p "${DB_PORT:-5432}" -U postgres; do
  echo "Database is not ready yet, sleeping 2s..."
  sleep 2
done

echo "=== [2/6] Setting up required cluster roles ==="
psql -h "${DB_HOST:-staging-db}" -p "${DB_PORT:-5432}" -U postgres -d postgres -v ON_ERROR_STOP=1 << 'EOF'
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

psql -h "${DB_HOST:-staging-db}" -p "${DB_PORT:-5432}" -U postgres -d postgres -v ON_ERROR_STOP=1 << EOF
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'm1s_migrator') THEN
    CREATE ROLE m1s_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS PASSWORD '${DB_APP_PASSWORD}';
  ELSE
    ALTER ROLE m1s_migrator PASSWORD '${DB_APP_PASSWORD}';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'm1s_app') THEN
    CREATE ROLE m1s_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT NOBYPASSRLS PASSWORD '${DB_APP_PASSWORD}';
  ELSE
    ALTER ROLE m1s_app PASSWORD '${DB_APP_PASSWORD}';
  END IF;
  GRANT ai_call_app TO m1s_app WITH INHERIT TRUE, SET TRUE;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'm1s_platform') THEN
    CREATE ROLE m1s_platform LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS INHERIT CONNECTION LIMIT 5 PASSWORD '${DB_PLATFORM_PASSWORD}';
  ELSE
    ALTER ROLE m1s_platform PASSWORD '${DB_PLATFORM_PASSWORD}';
  END IF;
  GRANT ai_call_platform TO m1s_platform WITH INHERIT TRUE, SET FALSE;
END \$\$;
EOF

echo "=== [3/6] Ensuring database ${DB_NAME:-ai_call_staging} exists ==="
DB_EXISTS=$(psql -h "${DB_HOST:-staging-db}" -p "${DB_PORT:-5432}" -U postgres -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '${DB_NAME:-ai_call_staging}'")
if [ "$DB_EXISTS" != "1" ]; then
  echo "Creating database ${DB_NAME:-ai_call_staging}..."
  psql -h "${DB_HOST:-staging-db}" -p "${DB_PORT:-5432}" -U postgres -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"${DB_NAME:-ai_call_staging}\" WITH OWNER = m1s_migrator ENCODING = 'UTF8';"
  psql -h "${DB_HOST:-staging-db}" -p "${DB_PORT:-5432}" -U postgres -d postgres -v ON_ERROR_STOP=1 -c "REVOKE ALL ON DATABASE \"${DB_NAME:-ai_call_staging}\" FROM PUBLIC; GRANT CONNECT ON DATABASE \"${DB_NAME:-ai_call_staging}\" TO m1s_app, m1s_platform;"
fi

echo "=== [4/6] Running schema migrations on ${DB_NAME:-ai_call_staging} ==="
psql -h "${DB_HOST:-staging-db}" -p "${DB_PORT:-5432}" -U postgres -d "${DB_NAME:-ai_call_staging}" -v ON_ERROR_STOP=1 << 'EOF'
CREATE TABLE IF NOT EXISTS public._dokploy_migrations (
    filename VARCHAR(255) PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
EOF

for mig_file in $(find /app/database/migrations -name "*.sql" | sort); do
  fname=$(basename "$mig_file")
  already=$(psql -h "${DB_HOST:-staging-db}" -p "${DB_PORT:-5432}" -U postgres -d "${DB_NAME:-ai_call_staging}" -tAc "SELECT 1 FROM public._dokploy_migrations WHERE filename = '$fname'" 2>/dev/null || true)
  if [ "$already" != "1" ]; then
    echo "Applying migration: $fname..."
    psql -h "${DB_HOST:-staging-db}" -p "${DB_PORT:-5432}" -U postgres -d "${DB_NAME:-ai_call_staging}" \
         -v ON_ERROR_STOP=1 \
         -v expected_database="${DB_NAME:-ai_call_staging}" \
         -v platform_login="m1s_platform" \
         -v target_database="${DB_NAME:-ai_call_staging}" \
         -f "$mig_file"
    psql -h "${DB_HOST:-staging-db}" -p "${DB_PORT:-5432}" -U postgres -d "${DB_NAME:-ai_call_staging}" \
         -v ON_ERROR_STOP=1 \
         -c "INSERT INTO public._dokploy_migrations (filename) VALUES ('$fname');"
  else
    echo "Migration $fname already applied."
  fi
done

echo "=== [5/6] Ensuring reference roles and lookup permissions ==="
psql -h "${DB_HOST:-staging-db}" -p "${DB_PORT:-5432}" -U postgres -d "${DB_NAME:-ai_call_staging}" -v ON_ERROR_STOP=1 << 'EOF'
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

echo "=== [6/6] Creating / Updating Super Admin user ${SUPER_ADMIN_EMAIL:-founder@durozen.in} ==="
psql -h "${DB_HOST:-staging-db}" -p "${DB_PORT:-5432}" -U postgres -d "${DB_NAME:-ai_call_staging}" -v ON_ERROR_STOP=1 << EOF
DO \$\$
DECLARE
  v_role_id BIGINT;
  v_user_id BIGINT;
BEGIN
  SELECT role_id INTO v_role_id FROM public.roles WHERE role_code = 'SUPER_ADMIN';

  SELECT user_id INTO v_user_id FROM public.users WHERE lower(email) = lower('${SUPER_ADMIN_EMAIL:-founder@durozen.in}') AND organization_id IS NULL;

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
      lower('${SUPER_ADMIN_EMAIL:-founder@durozen.in}'),
      '${SUPER_ADMIN_PASSWORD_HASH}',
      'active'
    );
    RAISE NOTICE 'Created Super Admin: %', '${SUPER_ADMIN_EMAIL:-founder@durozen.in}';
  ELSE
    UPDATE public.users
    SET password_hash = '${SUPER_ADMIN_PASSWORD_HASH}',
        status = 'active',
        role_id = v_role_id
    WHERE user_id = v_user_id;
    RAISE NOTICE 'Updated Super Admin password for: %', '${SUPER_ADMIN_EMAIL:-founder@durozen.in}';
  END IF;
END \$\$;
EOF

echo "=== Database initialization and Super Admin provisioning completed successfully! ==="
