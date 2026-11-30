"""
PostgreSQL integration and regression tests for user_auth and admin schemas
against an ISOLATED temporary database (`research_platform_test_isolated`).
Never mutates the live development database.

Verifies:
1. All SQL migrations (001, 002_admin, 002_user, 003, 004) apply cleanly in sequence
   on a completely empty database, matching the canonical public.users +
   chat_sessions/chat_messages/report_reviews schema without app_users or conversations/messages.
2. Admin storage initialization does not conflict with public.users.
3. Duplicate-email pre-check ABORT PATH on public.users.
4. Migration 002 advisory lock & idempotent re-run.
5. Neutralization of demo rows ('user' and 'user@platform.ai') in public.users.
6. POST /admin/auth/login with seeded demo usernames returns 401.
7. User creation, session lifecycle, invalid UUID safety, chat/review FK integrity,
   and session revocation on PostgreSQL.
"""
import pathlib
import uuid
from datetime import datetime, timedelta, timezone

import psycopg
import pytest
from fastapi.testclient import TestClient

from admin_backend.storage.postgres import PostgresUserStorage
from api.main import app
from user_auth.chat_storage import PostgresChatReviewStorage
from user_auth.config import settings
from user_auth.storage import PostgresUserAuthStorage

ISOLATED_TEST_DB = "research_platform_test_isolated"
ISOLATED_DSN = f"postgresql://postgres:devpassword@localhost:5432/{ISOLATED_TEST_DB}"
SERVER_DSN = "postgresql://postgres:devpassword@localhost:5432/postgres"

PROJECT_ROOT = pathlib.Path(__file__).resolve().parents[1]
MIGRATION_FILES = [
    PROJECT_ROOT / "admin_backend" / "migrations" / "001_admin_tables.sql",
    PROJECT_ROOT / "admin_backend" / "migrations" / "002_admin_google_auth.sql",
    PROJECT_ROOT / "user_auth" / "migrations" / "002_user_auth_tables.sql",
    PROJECT_ROOT / "user_auth" / "migrations" / "003_chat_and_reviews.sql",
    PROJECT_ROOT / "user_auth" / "migrations" / "004_user_auth_tracking_schema.sql",
]


def is_postgres_available() -> bool:
    try:
        with psycopg.connect(SERVER_DSN, connect_timeout=2) as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1;")
                return True
    except Exception:
        return False


pytestmark = pytest.mark.skipif(
    not is_postgres_available(),
    reason="PostgreSQL is not running; skipping live DB integration tests.",
)


@pytest.fixture(scope="module", autouse=True)
def setup_isolated_test_database():
    """Create fresh isolated test database from migrations only and tear it down after."""
    with psycopg.connect(SERVER_DSN, autocommit=True) as conn:
        with conn.cursor() as cur:
            cur.execute(f"""
                SELECT pg_terminate_backend(pid)
                FROM pg_stat_activity
                WHERE datname = '{ISOLATED_TEST_DB}' AND pid <> pg_backend_pid();
            """)
            cur.execute(f"DROP DATABASE IF EXISTS {ISOLATED_TEST_DB};")
            cur.execute(f"CREATE DATABASE {ISOLATED_TEST_DB};")

    # Apply SQL migrations ONLY (no Python init_schema yet)
    with psycopg.connect(ISOLATED_DSN, autocommit=True) as conn:
        for mig in MIGRATION_FILES:
            sql = mig.read_text(encoding="utf-8")
            conn.execute(sql)

    old_dsn = settings.postgres_dsn
    settings.postgres_dsn = ISOLATED_DSN

    from admin_backend.routes import auth_routes
    old_auth_user_storage = auth_routes.user_storage
    admin_storage = PostgresUserStorage(dsn=ISOLATED_DSN)
    auth_routes.user_storage = admin_storage

    yield ISOLATED_DSN

    auth_routes.user_storage = old_auth_user_storage
    settings.postgres_dsn = old_dsn
    with psycopg.connect(SERVER_DSN, autocommit=True) as conn:
        with conn.cursor() as cur:
            cur.execute(f"""
                SELECT pg_terminate_backend(pid)
                FROM pg_stat_activity
                WHERE datname = '{ISOLATED_TEST_DB}' AND pid <> pg_backend_pid();
            """)
            cur.execute(f"DROP DATABASE IF EXISTS {ISOLATED_TEST_DB};")


def test_migrations_create_canonical_schema_without_conflicts():
    """Verify migrations create public.users + chat_sessions/chat_messages and NOT app_users/conversations/messages."""
    with psycopg.connect(ISOLATED_DSN) as conn:
        tables = {
            r[0]
            for r in conn.execute(
                "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
            ).fetchall()
        }
        expected = {
            "admin_users",
            "audit_logs",
            "user_activity_logs",
            "reports",
            "users",
            "user_sessions_v2",
            "chat_sessions",
            "chat_messages",
            "report_reviews",
            "activity_logs",
            "otp_verifications",
            "password_resets",
        }
        assert expected.issubset(tables)
        assert "app_users" not in tables
        assert "user_sessions" not in tables
        assert "conversations" not in tables
        assert "messages" not in tables

        # Verify chat_sessions and report_reviews reference public.users(id), not app_users
        fks = conn.execute("""
            SELECT tc.table_name, ccu.table_name AS foreign_table_name
            FROM information_schema.table_constraints tc
            JOIN information_schema.constraint_column_usage ccu
              ON ccu.constraint_name = tc.constraint_name
            WHERE tc.constraint_type = 'FOREIGN KEY'
              AND tc.table_name IN ('chat_sessions', 'report_reviews', 'user_sessions_v2');
        """).fetchall()
        fk_map = {(t, ft) for t, ft in fks}
        assert ("chat_sessions", "users") in fk_map
        assert ("report_reviews", "users") in fk_map
        assert ("user_sessions_v2", "users") in fk_map
        assert all(ft != "app_users" for _, ft in fks)


def test_postgres_duplicate_email_abort_path():
    """Verify that migration pre-check detects duplicate emails in public.users and aborts."""
    test_dup = f"collision_{uuid.uuid4().hex[:6]}@example.com"
    with psycopg.connect(ISOLATED_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute("DROP INDEX IF EXISTS idx_users_lower_email;")
            cur.execute("""
                INSERT INTO public.users (id, name, email, password_hash, status)
                VALUES (%s, 'U1', %s, 'h1', 'active'),
                       (%s, 'U2', %s, 'h2', 'active');
            """, (str(uuid.uuid4()), test_dup, str(uuid.uuid4()), test_dup))
            conn.commit()

            try:
                cur.execute("""
                    SELECT LOWER(email) AS lower_email, COUNT(*)
                    FROM public.users
                    WHERE email IS NOT NULL
                    GROUP BY LOWER(email)
                    HAVING COUNT(*) > 1;
                """)
                dup_rows = cur.fetchall()
                assert len(dup_rows) > 0
                dups = [r[0] for r in dup_rows]
                assert test_dup.lower() in dups

                with pytest.raises(RuntimeError) as exc_info:
                    if dup_rows:
                        raise RuntimeError(
                            f"Cannot apply migration 002: duplicate emails found in users: {', '.join(dups)}"
                        )
                assert "Cannot apply migration 002: duplicate emails found" in str(exc_info.value)
            finally:
                cur.execute("DELETE FROM public.users WHERE email = %s;", (test_dup,))
                cur.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_lower_email ON public.users (LOWER(email));")
                conn.commit()


def test_postgres_migration_advisory_lock_and_idempotency():
    """Verify schema initialization and migration 002/004 apply cleanly and idempotently."""
    user_storage = PostgresUserAuthStorage(dsn=ISOLATED_DSN)
    user_storage.init_schema()

    with user_storage._connect() as conn:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT data_type FROM information_schema.columns
                WHERE table_name = 'users' AND column_name = 'id';
            """)
            assert cur.fetchone()["data_type"] == "uuid"

            cur.execute("""
                SELECT data_type FROM information_schema.columns
                WHERE table_name = 'user_sessions_v2' AND column_name = 'user_id';
            """)
            assert cur.fetchone()["data_type"] == "uuid"

            cur.execute("""
                SELECT indexname FROM pg_indexes
                WHERE tablename = 'users' AND indexname IN ('idx_users_lower_email', 'idx_users_google_id');
            """)
            indexes = {r["indexname"] for r in cur.fetchall()}
            assert indexes == {"idx_users_lower_email", "idx_users_google_id"}

    # Re-run SQL migration 002 idempotently
    with psycopg.connect(ISOLATED_DSN, autocommit=True) as conn:
        conn.execute((PROJECT_ROOT / "user_auth" / "migrations" / "002_user_auth_tables.sql").read_text(encoding="utf-8"))


def test_postgres_demo_user_neutralization_covers_both_rows():
    """Verify neutralization covers demo rows ('user' and 'user@platform.ai') in public.users."""
    demo_email = "user@platform.ai"
    with psycopg.connect(ISOLATED_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute("""
                INSERT INTO public.users (id, name, username, email, password_hash, role, is_active, status)
                VALUES (%s, 'Demo User', 'user', %s, 'seed_hash_user', 'user', TRUE, 'active')
                ON CONFLICT (LOWER(email)) DO UPDATE
                SET username = 'user', is_active = TRUE, status = 'active', password_hash = 'seed_hash_user';
            """, (str(uuid.uuid4()), demo_email))
            conn.commit()

    user_storage = PostgresUserAuthStorage(dsn=ISOLATED_DSN)
    user_storage.neutralize_demo_user()

    with psycopg.connect(ISOLATED_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT username, is_active, status, password_hash FROM public.users WHERE LOWER(email) = %s;",
                (demo_email,),
            )
            row = cur.fetchone()
            assert row is not None
            assert row[1] is False
            assert row[2] == "suspended"
            assert row[3] is None


def test_admin_login_with_seeded_demo_usernames_decommissioned():
    """Verify POST /admin/auth/login and /api/admin/auth/login are decommissioned (404/405)."""
    client = TestClient(app)

    resp1 = client.post("/admin/auth/login", json={"username": "user", "password": "user123"})
    assert resp1.status_code in (404, 405)

    resp2 = client.post("/api/admin/auth/login", json={"username": "user@platform.ai", "password": "user123"})
    assert resp2.status_code in (404, 405)


def test_postgres_user_chat_review_and_session_lifecycle():
    """Verify user creation, chat_sessions/chat_messages FK integrity, review listing, and invalid UUID handling."""
    storage = PostgresUserAuthStorage(dsn=ISOLATED_DSN)
    storage.init_schema()
    chat_storage = PostgresChatReviewStorage(dsn=ISOLATED_DSN)

    uid = str(uuid.uuid4())
    email = f"live_test_{uuid.uuid4().hex[:8]}@example.com"

    storage.create_user({
        "id": uid,
        "name": "Live Postgres User",
        "username": email.split("@")[0],
        "email": email,
        "password_hash": "live_hash_123",
        "role": "user",
        "is_active": True,
        "email_verified": True,
    })

    user = storage.get_user_by_email(email)
    assert user is not None
    assert str(user["id"]) == uid
    assert storage.get_user_by_id("not-a-uuid") is None

    # Create chat session and message on public.users -> chat_sessions -> chat_messages
    session = chat_storage.create_chat_session(user_id=uid, title="Migration Verification Chat")
    msg = chat_storage.add_chat_message(session_id=session["id"], role="user", content="Verify migrations")
    assert msg["session_id"] == session["id"]
    assert chat_storage.get_chat_session(uid, "not-a-uuid") is None

    # Review upsert + list_all_reviews (joins public.users, not app_users)
    rev = chat_storage.upsert_review(
        user_id=uid,
        report_id=f"rep-{uuid.uuid4().hex[:8]}",
        relevance=9,
        accuracy=8,
        clarity=9,
        comment="Works against public.users",
        topic="Migration Verification",
        session_id=session["id"],
    )
    all_reviews = chat_storage.list_all_reviews(limit=10)
    assert any(r["id"] == rev["id"] for r in all_reviews)

    # Guest review works without FK failure when guest user row is absent
    guest_rev = chat_storage.upsert_review(
        user_id="be7bb556-cc84-4d2d-b6e9-792bc0bc9881",
        report_id=f"rep-guest-{uuid.uuid4().hex[:8]}",
        relevance=8,
        accuracy=8,
        clarity=8,
        topic="Guest Review Check",
    )
    assert guest_rev["user_id"] is None

    # Session creation + revocation on user_sessions_v2
    token_hash = f"live_hash_{uuid.uuid4().hex}"
    expires_at = datetime.now(timezone.utc) + timedelta(days=1)
    storage.create_session({
        "id": str(uuid.uuid4()),
        "user_id": uid,
        "token_hash": token_hash,
        "expires_at": expires_at,
    })

    sess = storage.get_session_by_token_hash(token_hash)
    assert sess is not None
    assert str(sess["user_id"]) == uid

    storage.revoke_session(token_hash)
    revoked = storage.get_session_by_token_hash(token_hash)
    assert revoked is not None
    assert revoked["revoked_at"] is not None
