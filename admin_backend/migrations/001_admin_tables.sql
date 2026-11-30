-- ============================================================================
-- Migration: 001_admin_tables.sql
-- Description: Base PostgreSQL schema for Admin Backend and LTM reports.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS vector;

-- 1. Admin Users & RBAC
CREATE TABLE IF NOT EXISTS admin_users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username VARCHAR(100) UNIQUE,
    email VARCHAR(255),
    hashed_password VARCHAR(255),
    role VARCHAR(20) NOT NULL DEFAULT 'admin',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_admin_users_username ON admin_users(username);
CREATE INDEX IF NOT EXISTS idx_admin_users_role ON admin_users(role);

-- 2. Admin Audit Trail
CREATE TABLE IF NOT EXISTS audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    timestamp TIMESTAMPTZ NOT NULL,
    actor_username VARCHAR(100) NOT NULL,
    actor_role VARCHAR(20) NOT NULL,
    action VARCHAR(100) NOT NULL,
    resource_type VARCHAR(100) NOT NULL,
    resource_id VARCHAR(255),
    status VARCHAR(20) NOT NULL DEFAULT 'success',
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    client_ip VARCHAR(45)
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs (actor_username);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs (action);
CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs (resource_type, resource_id);

-- 3. User Activity Logs
CREATE TABLE IF NOT EXISTS user_activity_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    timestamp TIMESTAMPTZ NOT NULL,
    session_id VARCHAR(100) NOT NULL,
    username VARCHAR(100) NOT NULL,
    email VARCHAR(255),
    action VARCHAR(100) NOT NULL,
    topic VARCHAR(500),
    status VARCHAR(20) NOT NULL DEFAULT 'success',
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    client_ip VARCHAR(45),
    user_agent TEXT
);

CREATE INDEX IF NOT EXISTS idx_user_activity_timestamp ON user_activity_logs (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_user_activity_session ON user_activity_logs (session_id);
CREATE INDEX IF NOT EXISTS idx_user_activity_username ON user_activity_logs (username);
CREATE INDEX IF NOT EXISTS idx_user_activity_action ON user_activity_logs (action);
CREATE INDEX IF NOT EXISTS idx_user_activity_status ON user_activity_logs (status);

-- 4. Long-Term Memory Vector Store (pgvector)
CREATE TABLE IF NOT EXISTS reports (
    id UUID PRIMARY KEY,
    text TEXT NOT NULL,
    embedding public.vector(384) NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS reports_embedding_idx
    ON reports USING hnsw (embedding public.vector_cosine_ops);
