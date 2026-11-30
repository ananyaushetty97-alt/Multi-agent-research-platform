"""
PostgreSQL storage implementations for admin backend.
Provides persistent storage with separate admin and user tables.
"""
import json
import logging
import os
import threading
import uuid
from datetime import datetime, timezone
from typing import Optional, List, Dict, Any

import psycopg
from psycopg.rows import dict_row
from pgvector.psycopg import register_vector

from admin_backend.config import settings
from admin_backend.models.audit import (
    AuditLogEntry, AuditLogFilter, AuditAction,
    UserActivityLogEntry, UserActivityLogFilter, UserActivityAction
)
from admin_backend.models.auth import UserRecord, UserRole
from admin_backend.storage.interfaces import (
    UserStorageInterface,
    AuditStorageInterface,
)

log = logging.getLogger("admin_backend.storage.postgres")

# Table name constants (public.users is owned by user_auth migrations)
ADMIN_USERS_TABLE = "admin_users"
USER_USERS_TABLE = "users"
AUDIT_LOGS_TABLE = "audit_logs"
USER_ACTIVITY_LOGS_TABLE = "user_activity_logs"

CREATE_TABLES_SQL = """
CREATE EXTENSION IF NOT EXISTS vector;

-- Admin users table (for admin portal access)
CREATE TABLE IF NOT EXISTS {admin_users} (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username VARCHAR(100) UNIQUE,
    email VARCHAR(255),
    hashed_password VARCHAR(255),
    role VARCHAR(20) NOT NULL DEFAULT 'admin',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_login TIMESTAMPTZ,
    name VARCHAR(255),
    google_id VARCHAR(255),
    last_login_at TIMESTAMPTZ,
    created_by VARCHAR(255)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_email_lower ON {admin_users} (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_admin_users_google_id ON {admin_users} (google_id);

-- Admin audit logs table (for administrative actions)
CREATE TABLE IF NOT EXISTS {audit_logs} (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    timestamp TIMESTAMPTZ NOT NULL,
    actor_username VARCHAR(100) NOT NULL,
    actor_role VARCHAR(20) NOT NULL,
    action VARCHAR(100) NOT NULL,
    resource_type VARCHAR(100) NOT NULL,
    resource_id VARCHAR(255),
    status VARCHAR(20) NOT NULL DEFAULT 'success',
    details JSONB NOT NULL DEFAULT '{{}}'::jsonb,
    client_ip VARCHAR(45)
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON {audit_logs} (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON {audit_logs} (actor_username);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON {audit_logs} (action);
CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON {audit_logs} (resource_type, resource_id);

-- User activity logs table (for user portal actions)
CREATE TABLE IF NOT EXISTS {user_activity_logs} (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    timestamp TIMESTAMPTZ NOT NULL,
    session_id VARCHAR(100) NOT NULL,
    username VARCHAR(100) NOT NULL,
    email VARCHAR(255),
    action VARCHAR(100) NOT NULL,
    topic VARCHAR(500),
    status VARCHAR(20) NOT NULL DEFAULT 'success',
    details JSONB NOT NULL DEFAULT '{{}}'::jsonb,
    client_ip VARCHAR(45),
    user_agent TEXT
);

CREATE INDEX IF NOT EXISTS idx_user_activity_timestamp ON {user_activity_logs} (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_user_activity_session ON {user_activity_logs} (session_id);
CREATE INDEX IF NOT EXISTS idx_user_activity_username ON {user_activity_logs} (username);
CREATE INDEX IF NOT EXISTS idx_user_activity_action ON {user_activity_logs} (action);
CREATE INDEX IF NOT EXISTS idx_user_activity_status ON {user_activity_logs} (status);
""".format(
    admin_users=ADMIN_USERS_TABLE,
    audit_logs=AUDIT_LOGS_TABLE,
    user_activity_logs=USER_ACTIVITY_LOGS_TABLE,
)


def _is_valid_uuid(val: str) -> bool:
    try:
        uuid.UUID(str(val))
        return True
    except (ValueError, AttributeError, TypeError):
        return False


class PostgresUserStorage(UserStorageInterface):
    """PostgreSQL storage for users with separate admin and user tables."""

    def __init__(self, dsn: Optional[str] = None):
        self._dsn = dsn or settings.resolve_postgres_dsn()
        self._lock = threading.Lock()
        self._init_schema()

    def _connect(self):
        conn = psycopg.connect(self._dsn, connect_timeout=2, row_factory=dict_row)
        register_vector(conn)
        return conn

    def _init_schema(self):
        """Initialize database schema."""
        try:
            with self._connect() as conn:
                conn.execute(CREATE_TABLES_SQL)
                conn.commit()
            log.info("PostgreSQL admin schema initialized")
        except Exception as e:
            log.warning(f"Could not initialize PostgreSQL schema: {e}")

    def _get_table(self, role: str) -> str:
        """Get the appropriate table name based on role."""
        if role == "admin":
            return ADMIN_USERS_TABLE
        return USER_USERS_TABLE

    def get_by_username(self, username: str) -> Optional[Dict[str, Any]]:
        if not username:
            return None
        key = username.strip().lower()
        try:
            with self._connect() as conn:
                # Check admin table first
                row = conn.execute(
                    f"SELECT * FROM {ADMIN_USERS_TABLE} WHERE LOWER(username) = %s OR LOWER(email) = %s",
                    (key, key)
                ).fetchone()
                if row:
                    row['role'] = 'admin'
                    return dict(row)

                # Then check user table
                row = conn.execute(
                    f"SELECT * FROM {USER_USERS_TABLE} WHERE LOWER(username) = %s OR LOWER(email) = %s",
                    (key, key)
                ).fetchone()
                if row:
                    r = dict(row)
                    r['role'] = 'user'
                    if 'password_hash' in r and 'hashed_password' not in r:
                        r['hashed_password'] = r['password_hash']
                    return r
        except Exception as e:
            log.warning(f"Postgres user lookup failed: {e}")
        return None

    def get_by_id(self, user_id: str) -> Optional[Dict[str, Any]]:
        if not _is_valid_uuid(user_id):
            return None
        try:
            with self._connect() as conn:
                # Check admin table
                row = conn.execute(
                    f"SELECT * FROM {ADMIN_USERS_TABLE} WHERE id = %s",
                    (str(user_id),)
                ).fetchone()
                if row:
                    row['role'] = 'admin'
                    return dict(row)

                # Check user table
                row = conn.execute(
                    f"SELECT * FROM {USER_USERS_TABLE} WHERE id = %s",
                    (str(user_id),)
                ).fetchone()
                if row:
                    r = dict(row)
                    r['role'] = 'user'
                    if 'password_hash' in r and 'hashed_password' not in r:
                        r['hashed_password'] = r['password_hash']
                    return r
        except Exception as e:
            log.warning(f"Postgres user lookup by ID failed: {e}")
        return None

    def get_admin_by_email(self, email: str) -> Optional[Dict[str, Any]]:
        """Look up active administrator by email in admin_users table only."""
        clean_email = (email or "").strip().lower()
        if not clean_email:
            return None
        try:
            with self._connect() as conn:
                row = conn.execute(
                    f"SELECT * FROM {ADMIN_USERS_TABLE} WHERE LOWER(email) = %s",
                    (clean_email,)
                ).fetchone()
                if row:
                    row['role'] = 'admin'
                    return dict(row)
        except Exception as e:
            log.warning(f"Postgres admin lookup by email failed: {e}")
        return None

    def update_admin_login(self, admin_id: str, google_id: Optional[str] = None) -> None:
        """Update last_login_at and google_id for an administrator upon successful login."""
        try:
            now = datetime.now(timezone.utc)
            with self._connect() as conn:
                if google_id:
                    conn.execute(
                        f"UPDATE {ADMIN_USERS_TABLE} SET last_login_at = %s, last_login = %s, google_id = %s WHERE id = %s",
                        (now, now, google_id, admin_id)
                    )
                else:
                    conn.execute(
                        f"UPDATE {ADMIN_USERS_TABLE} SET last_login_at = %s, last_login = %s WHERE id = %s",
                        (now, now, admin_id)
                    )
                conn.commit()
        except Exception as e:
            log.warning(f"Postgres update admin login failed: {e}")

    def create_user(self, user_data: Dict[str, Any]) -> Dict[str, Any]:
        role = user_data.get("role", "user")
        table = self._get_table(role)
        pw_val = user_data.get("password_hash") or user_data.get("hashed_password")
        try:
            with self._connect() as conn:
                if table == ADMIN_USERS_TABLE:
                    conn.execute(
                        f"""
                        INSERT INTO {ADMIN_USERS_TABLE} (id, username, email, hashed_password, role, is_active, created_at, name, google_id, created_by)
                        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                        ON CONFLICT (username) DO UPDATE SET
                            email = EXCLUDED.email,
                            hashed_password = EXCLUDED.hashed_password,
                            role = EXCLUDED.role,
                            is_active = EXCLUDED.is_active
                        """,
                        (
                            user_data["id"],
                            user_data.get("username"),
                            user_data.get("email"),
                            pw_val,
                            role,
                            user_data.get("is_active", True),
                            user_data.get("created_at", datetime.now(timezone.utc)),
                            user_data.get("name"),
                            user_data.get("google_id"),
                            user_data.get("created_by"),
                        )
                    )
                else:
                    email_val = (user_data.get("email") or f"{user_data.get('username', 'user')}@local").strip().lower()
                    name_val = user_data.get("name") or user_data.get("full_name") or user_data.get("username") or "User"
                    is_active_val = bool(user_data.get("is_active", True))
                    conn.execute(
                        f"""
                        INSERT INTO {USER_USERS_TABLE} (id, name, email, password_hash, username, full_name, role, is_active, status, created_at)
                        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                        ON CONFLICT (id) DO UPDATE SET
                            email = EXCLUDED.email,
                            password_hash = EXCLUDED.password_hash,
                            username = EXCLUDED.username,
                            role = EXCLUDED.role,
                            is_active = EXCLUDED.is_active,
                            status = EXCLUDED.status
                        """,
                        (
                            user_data["id"],
                            name_val,
                            email_val,
                            pw_val,
                            user_data.get("username"),
                            name_val,
                            role,
                            is_active_val,
                            "active" if is_active_val else "suspended",
                            user_data.get("created_at", datetime.now(timezone.utc)),
                        )
                    )
                conn.commit()
            log.info(f"Created/updated {role} user: {user_data.get('username') or user_data.get('email')}")
        except Exception as e:
            log.warning(f"Postgres user creation failed: {e}")
        return user_data


class PostgresAuditStorage(AuditStorageInterface):
    """PostgreSQL storage for audit logs with persistence."""

    def __init__(self, dsn: Optional[str] = None):
        self._dsn = dsn or settings.resolve_postgres_dsn()
        self._lock = threading.Lock()
        self._init_schema()

    def _connect(self):
        conn = psycopg.connect(self._dsn, connect_timeout=2, row_factory=dict_row)
        register_vector(conn)
        return conn

    def _init_schema(self):
        """Initialize audit logs table."""
        try:
            with self._connect() as conn:
                conn.execute(CREATE_TABLES_SQL)
                conn.commit()
            log.info("PostgreSQL audit schema initialized")
        except Exception as e:
            log.warning(f"Could not initialize PostgreSQL audit schema: {e}")

    def append_audit_entry(self, entry: AuditLogEntry) -> None:
        try:
            with self._connect() as conn:
                conn.execute(
                    f"""
                    INSERT INTO {AUDIT_LOGS_TABLE}
                    (id, timestamp, actor_username, actor_role, action, resource_type, resource_id, status, details, client_ip)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        entry.id,
                        entry.timestamp,
                        entry.actor_username,
                        entry.actor_role,
                        entry.action.value if hasattr(entry.action, 'value') else entry.action,
                        entry.resource_type,
                        entry.resource_id,
                        entry.status,
                        json.dumps(entry.details),
                        entry.client_ip,
                    )
                )
                conn.commit()
        except Exception as e:
            log.warning(f"Could not write audit log to PostgreSQL: {e}")

    def query_audit_entries(self, filter_opts: AuditLogFilter) -> List[AuditLogEntry]:
        try:
            with self._connect() as conn:
                sql = f"SELECT * FROM {AUDIT_LOGS_TABLE} WHERE 1=1"
                params = []

                if filter_opts.actor:
                    sql += " AND (LOWER(actor_username) = LOWER(%s) OR actor_username ILIKE %s OR details->>'admin_email' ILIKE %s)"
                    params.extend([filter_opts.actor, f"%{filter_opts.actor}%", f"%{filter_opts.actor}%"])
                if filter_opts.action:
                    sql += " AND action = %s"
                    params.append(filter_opts.action.value if hasattr(filter_opts.action, 'value') else filter_opts.action)
                if filter_opts.resource_type:
                    sql += " AND resource_type = %s"
                    params.append(filter_opts.resource_type)
                if filter_opts.status:
                    sql += " AND status = %s"
                    params.append(filter_opts.status)
                if filter_opts.start_date:
                    sql += " AND timestamp >= %s"
                    params.append(filter_opts.start_date)
                if filter_opts.end_date:
                    sql += " AND timestamp <= %s"
                    params.append(filter_opts.end_date)

                sql += " ORDER BY timestamp DESC LIMIT %s OFFSET %s"
                params.extend([filter_opts.limit, filter_opts.offset])

                rows = conn.execute(sql, params).fetchall()

                entries = []
                for row in rows:
                    entries.append(AuditLogEntry(
                        id=str(row["id"]),
                        timestamp=row["timestamp"].isoformat() if hasattr(row["timestamp"], 'isoformat') else str(row["timestamp"]),
                        actor_username=row["actor_username"],
                        actor_role=row["actor_role"],
                        action=AuditAction(row["action"]),
                        resource_type=row["resource_type"],
                        resource_id=row["resource_id"],
                        status=row["status"],
                        details=row["details"] if isinstance(row["details"], dict) else json.loads(row["details"]),
                        client_ip=row["client_ip"],
                    ))
                return entries
        except Exception as e:
            log.warning(f"Could not query audit logs from PostgreSQL: {e}")
            return []

    # User Activity Logs methods
    def append_user_activity_entry(self, entry: UserActivityLogEntry) -> None:
        try:
            with self._connect() as conn:
                conn.execute(
                    f"""
                    INSERT INTO {USER_ACTIVITY_LOGS_TABLE}
                    (id, timestamp, session_id, username, email, action, topic, status, details, client_ip, user_agent)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        entry.id,
                        entry.timestamp,
                        entry.session_id,
                        entry.username,
                        entry.email,
                        entry.action.value if hasattr(entry.action, 'value') else entry.action,
                        entry.topic,
                        entry.status,
                        json.dumps(entry.details),
                        entry.client_ip,
                        entry.user_agent,
                    )
                )
                conn.commit()
        except Exception as e:
            log.warning(f"Could not write user activity log to PostgreSQL: {e}")

    def query_user_activity_entries(self, filter_opts: UserActivityLogFilter) -> List[UserActivityLogEntry]:
        try:
            with self._connect() as conn:
                sql = f"SELECT * FROM {USER_ACTIVITY_LOGS_TABLE} WHERE 1=1"
                params = []

                if filter_opts.username:
                    sql += " AND LOWER(username) = LOWER(%s)"
                    params.append(filter_opts.username)
                if filter_opts.action:
                    sql += " AND action = %s"
                    params.append(filter_opts.action.value if hasattr(filter_opts.action, 'value') else filter_opts.action)
                if filter_opts.status:
                    sql += " AND status = %s"
                    params.append(filter_opts.status)
                if filter_opts.session_id:
                    sql += " AND session_id = %s"
                    params.append(filter_opts.session_id)
                if filter_opts.start_date:
                    sql += " AND timestamp >= %s"
                    params.append(filter_opts.start_date)
                if filter_opts.end_date:
                    sql += " AND timestamp <= %s"
                    params.append(filter_opts.end_date)

                sql += " ORDER BY timestamp DESC LIMIT %s OFFSET %s"
                params.extend([filter_opts.limit, filter_opts.offset])

                rows = conn.execute(sql, params).fetchall()

                entries = []
                for row in rows:
                    entries.append(UserActivityLogEntry(
                        id=str(row["id"]),
                        timestamp=row["timestamp"].isoformat() if hasattr(row["timestamp"], 'isoformat') else str(row["timestamp"]),
                        session_id=row["session_id"],
                        username=row["username"],
                        email=row["email"],
                        action=UserActivityAction(row["action"]),
                        topic=row["topic"],
                        status=row["status"],
                        details=row["details"] if isinstance(row["details"], dict) else json.loads(row["details"]),
                        client_ip=row["client_ip"],
                        user_agent=row["user_agent"],
                    ))
                return entries
        except Exception as e:
            log.warning(f"Could not query user activity logs from PostgreSQL: {e}")
            return []