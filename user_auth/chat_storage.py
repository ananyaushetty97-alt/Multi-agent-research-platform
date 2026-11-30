"""
Storage layer for server-side chat sessions, messages, and report reviews.
Supports both PostgreSQL (production) and thread-safe In-Memory (testing/offline).
"""

import json
import logging
import threading
import uuid
from abc import ABC, abstractmethod
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import psycopg
from psycopg.rows import dict_row

from user_auth.config import settings

log = logging.getLogger("user_auth.chat_storage")


class ChatReviewStorageInterface(ABC):
    @abstractmethod
    def create_chat_session(self, user_id: str, title: str = "New Research", session_id: Optional[str] = None) -> Dict[str, Any]:
        pass

    @abstractmethod
    def list_chat_sessions(self, user_id: str) -> List[Dict[str, Any]]:
        pass

    @abstractmethod
    def get_chat_session(self, user_id: str, session_id: str) -> Optional[Dict[str, Any]]:
        pass

    @abstractmethod
    def rename_chat_session(self, user_id: str, session_id: str, title: str) -> Optional[Dict[str, Any]]:
        pass

    @abstractmethod
    def delete_chat_session(self, user_id: str, session_id: str) -> bool:
        pass

    @abstractmethod
    def add_chat_message(
        self,
        session_id: str,
        role: str,
        content: str,
        search_results: Optional[List[Dict[str, Any]]] = None,
        score: Optional[Dict[str, Any]] = None,
        intent: Optional[str] = None,
        seconds: Optional[float] = None,
        cached: bool = False,
    ) -> Dict[str, Any]:
        pass

    @abstractmethod
    def upsert_review(
        self,
        user_id: str,
        report_id: str,
        relevance: int,
        accuracy: int,
        clarity: int,
        comment: Optional[str] = None,
        topic: Optional[str] = None,
        session_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        pass

    @abstractmethod
    def get_user_review(self, user_id: str, report_id: str) -> Optional[Dict[str, Any]]:
        pass

    @abstractmethod
    def list_user_reviews(self, user_id: str) -> List[Dict[str, Any]]:
        pass

    @abstractmethod
    def list_all_reviews(self, limit: int = 100) -> List[Dict[str, Any]]:
        pass

    @abstractmethod
    def get_user_conversations_with_messages(self, user_id: str) -> List[Dict[str, Any]]:
        pass

    @abstractmethod
    def count_user_conversations(self, user_id: str) -> int:
        pass

    @abstractmethod
    def count_user_messages(self, user_id: str) -> int:
        pass

    @abstractmethod
    def get_total_conversations_count(self) -> int:
        pass

    @abstractmethod
    def get_total_messages_count(self) -> int:
        pass


class InMemoryChatReviewStorage(ChatReviewStorageInterface):
    def __init__(self):
        self._sessions: Dict[str, Dict[str, Any]] = {}
        self._messages: Dict[str, List[Dict[str, Any]]] = {}
        self._reviews: Dict[str, Dict[str, Any]] = {}  # key: f"{user_id}:{report_id}"
        self._lock = threading.Lock()

    def create_chat_session(self, user_id: str, title: str = "New Research", session_id: Optional[str] = None) -> Dict[str, Any]:
        with self._lock:
            sid = session_id or str(uuid.uuid4())
            now_iso = datetime.now(timezone.utc).isoformat()
            record = {
                "id": sid,
                "user_id": str(user_id),
                "title": title[:255],
                "created_at": now_iso,
                "updated_at": now_iso,
            }
            self._sessions[sid] = record
            self._messages[sid] = []
            return dict(record)

    def list_chat_sessions(self, user_id: str) -> List[Dict[str, Any]]:
        with self._lock:
            user_str = str(user_id)
            matched = [dict(s) for s in self._sessions.values() if s["user_id"] == user_str]
            matched.sort(key=lambda s: s["updated_at"], reverse=True)
            return matched

    def get_chat_session(self, user_id: str, session_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            s = self._sessions.get(str(session_id))
            if not s or s["user_id"] != str(user_id):
                return None
            res = dict(s)
            res["messages"] = [dict(m) for m in self._messages.get(str(session_id), [])]
            return res

    def rename_chat_session(self, user_id: str, session_id: str, title: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            s = self._sessions.get(str(session_id))
            if not s or s["user_id"] != str(user_id):
                return None
            s["title"] = title[:255]
            s["updated_at"] = datetime.now(timezone.utc).isoformat()
            return dict(s)

    def delete_chat_session(self, user_id: str, session_id: str) -> bool:
        with self._lock:
            s = self._sessions.get(str(session_id))
            if not s or s["user_id"] != str(user_id):
                return False
            del self._sessions[str(session_id)]
            self._messages.pop(str(session_id), None)
            return True

    def add_chat_message(
        self,
        session_id: str,
        role: str,
        content: str,
        search_results: Optional[List[Dict[str, Any]]] = None,
        score: Optional[Dict[str, Any]] = None,
        intent: Optional[str] = None,
        seconds: Optional[float] = None,
        cached: bool = False,
    ) -> Dict[str, Any]:
        with self._lock:
            sid = str(session_id)
            msg_id = str(uuid.uuid4())
            now_iso = datetime.now(timezone.utc).isoformat()
            msg = {
                "id": msg_id,
                "session_id": sid,
                "role": role,
                "content": content,
                "search_results": search_results or [],
                "score": score,
                "intent": intent,
                "seconds": seconds,
                "cached": cached,
                "created_at": now_iso,
            }
            self._messages.setdefault(sid, []).append(msg)
            if sid in self._sessions:
                self._sessions[sid]["updated_at"] = now_iso
            return dict(msg)

    def upsert_review(
        self,
        user_id: str,
        report_id: str,
        relevance: int,
        accuracy: int,
        clarity: int,
        comment: Optional[str] = None,
        topic: Optional[str] = None,
        session_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        with self._lock:
            key = f"{user_id}:{report_id}"
            now_iso = datetime.now(timezone.utc).isoformat()
            existing = self._reviews.get(key)
            rid = existing["id"] if existing else str(uuid.uuid4())
            record = {
                "id": rid,
                "user_id": str(user_id),
                "session_id": str(session_id) if session_id else None,
                "report_id": str(report_id),
                "topic": topic[:255] if topic else None,
                "relevance": relevance,
                "accuracy": accuracy,
                "clarity": clarity,
                "comment": comment[:1000] if comment else None,
                "created_at": existing["created_at"] if existing else now_iso,
                "updated_at": now_iso,
            }
            self._reviews[key] = record
            return dict(record)

    def get_user_review(self, user_id: str, report_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            key = f"{user_id}:{report_id}"
            rev = self._reviews.get(key)
            return dict(rev) if rev else None

    def list_user_reviews(self, user_id: str) -> List[Dict[str, Any]]:
        with self._lock:
            user_str = str(user_id)
            matched = [dict(r) for r in self._reviews.values() if r["user_id"] == user_str]
            matched.sort(key=lambda r: r["created_at"], reverse=True)
            return matched

    def list_all_reviews(self, limit: int = 100) -> List[Dict[str, Any]]:
        with self._lock:
            all_revs = [dict(r) for r in self._reviews.values()]
            all_revs.sort(key=lambda r: r.get("created_at", ""), reverse=True)
            for r in all_revs:
                r["overall"] = round((r.get("relevance", 8) + r.get("accuracy", 8) + r.get("clarity", 8)) / 3.0, 1)
                r["reviewer_username"] = r.get("reviewer_username") or "User"
            return all_revs[:limit]

    def get_user_conversations_with_messages(self, user_id: str) -> List[Dict[str, Any]]:
        with self._lock:
            user_str = str(user_id)
            matched = [dict(s) for s in self._sessions.values() if s["user_id"] == user_str]
            matched.sort(key=lambda s: s["created_at"], reverse=True)
            for s in matched:
                sid = s["id"]
                s["messages"] = [dict(m) for m in self._messages.get(sid, [])]
            return matched

    def count_user_conversations(self, user_id: str) -> int:
        with self._lock:
            user_str = str(user_id)
            return sum(1 for s in self._sessions.values() if s["user_id"] == user_str)

    def count_user_messages(self, user_id: str) -> int:
        with self._lock:
            user_str = str(user_id)
            total = 0
            for s in self._sessions.values():
                if s["user_id"] == user_str:
                    total += len(self._messages.get(s["id"], []))
            return total

    def get_total_conversations_count(self) -> int:
        with self._lock:
            return len(self._sessions)

    def get_total_messages_count(self) -> int:
        with self._lock:
            return sum(len(msgs) for msgs in self._messages.values())

    # Aliases
    create_conversation = create_chat_session
    add_message = add_chat_message


class PostgresChatReviewStorage(ChatReviewStorageInterface):
    def __init__(self, dsn: Optional[str] = None):
        self._dsn = dsn or settings.postgres_dsn

    @staticmethod
    def _is_valid_uuid(val: Optional[str]) -> bool:
        if not val:
            return False
        try:
            uuid.UUID(str(val))
            return True
        except (ValueError, AttributeError, TypeError):
            return False

    def _connect(self) -> psycopg.Connection:
        return psycopg.connect(self._dsn, connect_timeout=3, row_factory=dict_row)

    def init_schema(self) -> None:
        """Ensure chat_sessions, chat_messages, and report_reviews tables exist referencing public.users."""
        with self._connect() as conn:
            conn.execute("""
                CREATE TABLE IF NOT EXISTS public.chat_sessions (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
                    title VARCHAR(255) NOT NULL DEFAULT 'New Research',
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
                );
                CREATE INDEX IF NOT EXISTS idx_chat_sessions_user_updated
                    ON public.chat_sessions (user_id, updated_at DESC);

                CREATE TABLE IF NOT EXISTS public.chat_messages (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    session_id UUID NOT NULL REFERENCES public.chat_sessions(id) ON DELETE CASCADE,
                    role VARCHAR(32) NOT NULL,
                    content TEXT NOT NULL,
                    search_results JSONB DEFAULT '[]'::jsonb,
                    score JSONB,
                    intent VARCHAR(64),
                    seconds FLOAT,
                    cached BOOLEAN NOT NULL DEFAULT FALSE,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                );
                CREATE INDEX IF NOT EXISTS idx_chat_messages_session_created
                    ON public.chat_messages (session_id, created_at ASC);

                CREATE TABLE IF NOT EXISTS public.report_reviews (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
                    session_id UUID REFERENCES public.chat_sessions(id) ON DELETE SET NULL,
                    report_id VARCHAR(255) NOT NULL,
                    topic VARCHAR(255),
                    relevance INT NOT NULL CHECK (relevance >= 1 AND relevance <= 10),
                    accuracy INT NOT NULL CHECK (accuracy >= 1 AND accuracy <= 10),
                    clarity INT NOT NULL CHECK (clarity >= 1 AND clarity <= 10),
                    comment VARCHAR(1000),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    CONSTRAINT uq_report_reviews_user_report UNIQUE (user_id, report_id)
                );
                CREATE INDEX IF NOT EXISTS idx_report_reviews_user
                    ON public.report_reviews (user_id);
                CREATE INDEX IF NOT EXISTS idx_report_reviews_created
                    ON public.report_reviews (created_at DESC);
            """)
            conn.commit()

    def create_chat_session(self, user_id: str, title: str = "New Research", session_id: Optional[str] = None) -> Dict[str, Any]:
        sid = session_id or str(uuid.uuid4())
        with self._connect() as conn:
            row = conn.execute(
                """
                INSERT INTO public.chat_sessions (id, user_id, title)
                VALUES (%s, %s, %s)
                RETURNING id, user_id, title, created_at, updated_at
                """,
                (sid, str(user_id), title[:255]),
            ).fetchone()
            conn.commit()
            res = dict(row)
            res["id"] = str(res["id"])
            res["user_id"] = str(res["user_id"])
            return res

    def list_chat_sessions(self, user_id: str) -> List[Dict[str, Any]]:
        if not self._is_valid_uuid(user_id):
            return []
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, user_id, title, created_at, updated_at
                FROM public.chat_sessions
                WHERE user_id = %s
                ORDER BY updated_at DESC
                """,
                (str(user_id),),
            ).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                d["id"] = str(d["id"])
                d["user_id"] = str(d["user_id"])
                out.append(d)
            return out

    def get_chat_session(self, user_id: str, session_id: str) -> Optional[Dict[str, Any]]:
        if not self._is_valid_uuid(user_id) or not self._is_valid_uuid(session_id):
            return None
        with self._connect() as conn:
            s_row = conn.execute(
                """
                SELECT id, user_id, title, created_at, updated_at
                FROM public.chat_sessions
                WHERE id = %s AND user_id = %s
                """,
                (str(session_id), str(user_id)),
            ).fetchone()
            if not s_row:
                return None

            m_rows = conn.execute(
                """
                SELECT id, session_id, role, content, search_results, score, intent, seconds, cached, created_at
                FROM public.chat_messages
                WHERE session_id = %s
                ORDER BY created_at ASC
                """,
                (str(session_id),),
            ).fetchall()

            res = dict(s_row)
            res["id"] = str(res["id"])
            res["user_id"] = str(res["user_id"])
            messages = []
            for m in m_rows:
                md = dict(m)
                md["id"] = str(md["id"])
                md["session_id"] = str(md["session_id"])
                messages.append(md)
            res["messages"] = messages
            return res

    def rename_chat_session(self, user_id: str, session_id: str, title: str) -> Optional[Dict[str, Any]]:
        if not self._is_valid_uuid(user_id) or not self._is_valid_uuid(session_id):
            return None
        with self._connect() as conn:
            row = conn.execute(
                """
                UPDATE public.chat_sessions
                SET title = %s, updated_at = now()
                WHERE id = %s AND user_id = %s
                RETURNING id, user_id, title, created_at, updated_at
                """,
                (title[:255], str(session_id), str(user_id)),
            ).fetchone()
            conn.commit()
            if not row:
                return None
            res = dict(row)
            res["id"] = str(res["id"])
            res["user_id"] = str(res["user_id"])
            return res

    def delete_chat_session(self, user_id: str, session_id: str) -> bool:
        if not self._is_valid_uuid(user_id) or not self._is_valid_uuid(session_id):
            return False
        with self._connect() as conn:
            cur = conn.execute(
                """
                DELETE FROM public.chat_sessions
                WHERE id = %s AND user_id = %s
                """,
                (str(session_id), str(user_id)),
            )
            conn.commit()
            return cur.rowcount > 0

    def add_chat_message(
        self,
        session_id: str,
        role: str,
        content: str,
        search_results: Optional[List[Dict[str, Any]]] = None,
        score: Optional[Dict[str, Any]] = None,
        intent: Optional[str] = None,
        seconds: Optional[float] = None,
        cached: bool = False,
    ) -> Dict[str, Any]:
        with self._connect() as conn:
            row = conn.execute(
                """
                INSERT INTO public.chat_messages (id, session_id, role, content, search_results, score, intent, seconds, cached)
                VALUES (gen_random_uuid(), %s, %s, %s, %s, %s, %s, %s, %s)
                RETURNING id, session_id, role, content, search_results, score, intent, seconds, cached, created_at
                """,
                (
                    str(session_id),
                    role,
                    content,
                    json.dumps(search_results or []),
                    json.dumps(score) if score else None,
                    intent,
                    seconds,
                    cached,
                ),
            ).fetchone()
            conn.execute("UPDATE public.chat_sessions SET updated_at = now() WHERE id = %s", (str(session_id),))
            conn.commit()
            res = dict(row)
            res["id"] = str(res["id"])
            res["session_id"] = str(res["session_id"])
            return res

    def upsert_review(
        self,
        user_id: str,
        report_id: str,
        relevance: int,
        accuracy: int,
        clarity: int,
        comment: Optional[str] = None,
        topic: Optional[str] = None,
        session_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        clean_session_id = None
        if session_id:
            try:
                parsed_uuid = str(uuid.UUID(str(session_id).strip()))
                with self._connect() as chk_conn:
                    exists = chk_conn.execute(
                        "SELECT 1 FROM public.chat_sessions WHERE id = %s",
                        (parsed_uuid,),
                    ).fetchone()
                    if exists:
                        clean_session_id = parsed_uuid
            except Exception:
                clean_session_id = None

        effective_user_id: Optional[str] = None
        if user_id and self._is_valid_uuid(user_id):
            with self._connect() as chk_conn:
                u_exists = chk_conn.execute(
                    "SELECT 1 FROM public.users WHERE id = %s",
                    (str(user_id),),
                ).fetchone()
                if u_exists:
                    effective_user_id = str(user_id)

        with self._connect() as conn:
            row = conn.execute(
                """
                INSERT INTO public.report_reviews (id, user_id, session_id, report_id, topic, relevance, accuracy, clarity, comment, created_at, updated_at)
                VALUES (gen_random_uuid(), %s, %s, %s, %s, %s, %s, %s, %s, now(), now())
                ON CONFLICT (user_id, report_id) DO UPDATE SET
                    relevance = EXCLUDED.relevance,
                    accuracy = EXCLUDED.accuracy,
                    clarity = EXCLUDED.clarity,
                    comment = EXCLUDED.comment,
                    topic = COALESCE(EXCLUDED.topic, report_reviews.topic),
                    session_id = COALESCE(EXCLUDED.session_id, report_reviews.session_id),
                    updated_at = now()
                RETURNING id, user_id, session_id, report_id, topic, relevance, accuracy, clarity, comment, created_at, updated_at
                """,
                (
                    effective_user_id,
                    clean_session_id,
                    str(report_id),
                    topic[:255] if topic else None,
                    relevance,
                    accuracy,
                    clarity,
                    comment[:1000] if comment else None,
                ),
            ).fetchone()
            conn.commit()
            res = dict(row)
            res["id"] = str(res["id"])
            res["user_id"] = str(res["user_id"]) if res.get("user_id") else None
            if res.get("session_id"):
                res["session_id"] = str(res["session_id"])
            return res

    def get_user_review(self, user_id: str, report_id: str) -> Optional[Dict[str, Any]]:
        if not self._is_valid_uuid(user_id):
            return None
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT id, user_id, session_id, report_id, topic, relevance, accuracy, clarity, comment, created_at, updated_at
                FROM public.report_reviews
                WHERE user_id = %s AND report_id = %s
                """,
                (str(user_id), str(report_id)),
            ).fetchone()
            if not row:
                return None
            res = dict(row)
            res["id"] = str(res["id"])
            res["user_id"] = str(res["user_id"]) if res.get("user_id") else None
            if res.get("session_id"):
                res["session_id"] = str(res["session_id"])
            return res

    def list_user_reviews(self, user_id: str) -> List[Dict[str, Any]]:
        if not self._is_valid_uuid(user_id):
            return []
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, user_id, session_id, report_id, topic, relevance, accuracy, clarity, comment, created_at, updated_at
                FROM public.report_reviews
                WHERE user_id = %s
                ORDER BY created_at DESC
                """,
                (str(user_id),),
            ).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                d["id"] = str(d["id"])
                d["user_id"] = str(d["user_id"]) if d.get("user_id") else None
                if d.get("session_id"):
                    d["session_id"] = str(d["session_id"])
                out.append(d)
            return out

    def list_all_reviews(self, limit: int = 100) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT r.id, r.user_id, r.session_id, r.report_id, r.topic, r.relevance, r.accuracy, r.clarity, r.comment, r.created_at, r.updated_at,
                       COALESCE(u.username, u.name, u.email, 'User') as reviewer_username,
                       u.email as reviewer_email
                FROM public.report_reviews r
                LEFT JOIN public.users u ON r.user_id = u.id
                ORDER BY r.created_at DESC
                LIMIT %s
                """,
                (limit,),
            ).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                d["id"] = str(d["id"])
                d["user_id"] = str(d["user_id"]) if d.get("user_id") else None
                if d.get("session_id"):
                    d["session_id"] = str(d["session_id"])
                d["overall"] = round((d["relevance"] + d["accuracy"] + d["clarity"]) / 3.0, 1)
                out.append(d)
            return out

    def get_user_conversations_with_messages(self, user_id: str) -> List[Dict[str, Any]]:
        if not self._is_valid_uuid(user_id):
            return []
        with self._connect() as conn:
            s_rows = conn.execute(
                """
                SELECT id, user_id, title, created_at, updated_at
                FROM public.chat_sessions
                WHERE user_id = %s
                ORDER BY created_at DESC
                """,
                (str(user_id),),
            ).fetchall()
            conversations = []
            for s in s_rows:
                sd = dict(s)
                sd["id"] = str(sd["id"])
                sd["user_id"] = str(sd["user_id"])
                m_rows = conn.execute(
                    """
                    SELECT id, session_id, role, content, search_results, score, intent, seconds, cached, created_at
                    FROM public.chat_messages
                    WHERE session_id = %s
                    ORDER BY created_at ASC
                    """,
                    (sd["id"],),
                ).fetchall()
                messages = []
                for m in m_rows:
                    md = dict(m)
                    md["id"] = str(md["id"])
                    md["session_id"] = str(md["session_id"])
                    messages.append(md)
                sd["messages"] = messages
                conversations.append(sd)
            return conversations

    def count_user_conversations(self, user_id: str) -> int:
        if not self._is_valid_uuid(user_id):
            return 0
        with self._connect() as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS cnt FROM public.chat_sessions WHERE user_id = %s;",
                (str(user_id),),
            ).fetchone()
            return row["cnt"] if row else 0

    def count_user_messages(self, user_id: str) -> int:
        if not self._is_valid_uuid(user_id):
            return 0
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT COUNT(*) AS cnt 
                FROM public.chat_messages m
                JOIN public.chat_sessions s ON m.session_id = s.id
                WHERE s.user_id = %s;
                """,
                (str(user_id),),
            ).fetchone()
            return row["cnt"] if row else 0

    def get_total_conversations_count(self) -> int:
        with self._connect() as conn:
            row = conn.execute("SELECT COUNT(*) AS cnt FROM public.chat_sessions;").fetchone()
            return row["cnt"] if row else 0

    def get_total_messages_count(self) -> int:
        with self._connect() as conn:
            row = conn.execute("SELECT COUNT(*) AS cnt FROM public.chat_messages;").fetchone()
            return row["cnt"] if row else 0

    # Aliases
    create_conversation = create_chat_session
    add_message = add_chat_message


_storage_instance: Optional[ChatReviewStorageInterface] = None


def get_chat_review_storage() -> ChatReviewStorageInterface:
    global _storage_instance
    if _storage_instance is not None:
        return _storage_instance

    if settings.auth_storage_backend == "postgres":
        _storage_instance = PostgresChatReviewStorage()
    else:
        _storage_instance = InMemoryChatReviewStorage()
    return _storage_instance


def set_chat_review_storage(storage: Optional[ChatReviewStorageInterface]) -> None:
    global _storage_instance
    _storage_instance = storage
