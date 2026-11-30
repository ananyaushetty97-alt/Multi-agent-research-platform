-- ============================================================================
-- Migration: 002_user_auth_tables.sql
-- Description: Canonical public.users table and v2 user sessions.
-- Source of truth: public.users (replaces legacy app_users / user_sessions).
-- ============================================================================

BEGIN;

-- Acquire transactional advisory lock to prevent concurrent worker migration races
-- Constant: 742910482 (matches settings.migration_advisory_lock_id in user_auth/config.py)
SELECT pg_advisory_xact_lock(742910482);

-- 1. Canonical Users Table
CREATE TABLE IF NOT EXISTS public.users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(100) NOT NULL,
    email VARCHAR(255) NOT NULL,
    password_hash VARCHAR(255),
    auth_provider VARCHAR(50) NOT NULL DEFAULT 'email',
    google_id VARCHAR(255),
    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at TIMESTAMPTZ,
    username VARCHAR(255),
    role VARCHAR(50) DEFAULT 'user',
    is_active BOOLEAN DEFAULT TRUE,
    full_name VARCHAR(255)
);

-- Pre-check for unexpected duplicate emails before creating unique index
DO $$
DECLARE
    dup_emails TEXT;
BEGIN
    SELECT string_agg(lower_email, ', ')
    INTO dup_emails
    FROM (
        SELECT LOWER(email) AS lower_email
        FROM public.users
        WHERE email IS NOT NULL
        GROUP BY LOWER(email)
        HAVING COUNT(*) > 1
    ) s;

    IF dup_emails IS NOT NULL THEN
        RAISE EXCEPTION 'Cannot apply migration 002: duplicate emails found in users: %. Migration aborted, no changes made.', dup_emails;
    END IF;
END $$;

-- Neutralize any legacy demo user row in public.users
UPDATE public.users
SET status = 'suspended',
    is_active = FALSE,
    password_hash = NULL
WHERE LOWER(email) = 'user@platform.ai' OR LOWER(username) IN ('user', 'user@platform.ai');

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_lower_email ON public.users (LOWER(email));
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id ON public.users (google_id) WHERE google_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_status ON public.users (status);
CREATE INDEX IF NOT EXISTS idx_users_created_at ON public.users (created_at DESC);

-- 2. User Sessions Table (v2)
CREATE TABLE IF NOT EXISTS public.user_sessions_v2 (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    token_hash VARCHAR(64) UNIQUE NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    user_agent TEXT,
    ip VARCHAR(45)
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_v2_token_hash ON public.user_sessions_v2(token_hash);
CREATE INDEX IF NOT EXISTS idx_user_sessions_v2_user_id ON public.user_sessions_v2(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_v2_expires_at ON public.user_sessions_v2(expires_at);

COMMIT;
