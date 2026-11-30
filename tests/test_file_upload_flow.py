"""Regression tests for local file upload report generation and follow-up flow."""
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

import api.main as api_main
from agents.answer_agent import answer_agent
from agents.history_utils import split_topic_and_files, uploaded_files_context, select_relevant_file_excerpt
from agents.modify_agent import modify_agent
from agents.router_agent import router_agent
from agents.search_agent import search_agent
from agents.summarize_agent import summarize_agent
from agents.write_agent import write_agent
from user_auth.dependencies import get_optional_user


def test_user_api_js_generate_with_files_sends_credentials_and_csrf_header():
    api_js = Path("ui/user/js/api.js").read_text(encoding="utf-8")
    start = api_js.index("async function generateWithFiles")
    end = api_js.index("async function health", start)
    fn_body = api_js[start:end]
    assert 'credentials: "include"' in fn_body
    assert '"X-Requested-With": "XMLHttpRequest"' in fn_body
    assert "res.status === 401" in fn_body


def test_search_agent_skips_tavily_for_any_prompt_when_file_attached():
    state = {
        "topic": (
            "Explain the lotus effect"
            "\n\n--- UPLOADED FILES CONTENT ---\n--- FILE: Unit 2.pdf ---\nLotus leaf water contact angle is 160 degrees."
        )
    }
    with patch("agents.search_agent.tavily.search", side_effect=AssertionError("Tavily should be skipped")):
        res = search_agent(state)
    assert res == {"search_results": []}


def test_search_agent_allows_tavily_only_when_explicitly_requested_with_file():
    captured = {}

    def fake_search(**kwargs):
        captured.update(kwargs)
        return {"results": []}

    state = {
        "topic": (
            "Compare with online sources on lotus effect"
            "\n\n--- UPLOADED FILES CONTENT ---\n--- FILE: Unit 2.pdf ---\nLotus leaf content."
        )
    }
    with patch("agents.search_agent.tavily.search", side_effect=fake_search):
        res = search_agent(state)
    assert res == {"search_results": []}
    assert captured["query"] == "Compare with online sources on lotus effect"
    assert len(captured["query"]) <= 380


def test_select_relevant_file_excerpt_finds_deep_multipage_content():
    intro = "Unit 0: Introduction to Biomimetics and Nature-Inspired Technologies.\n\n"
    filler = ("General background filler paragraph on solar cells and photovoltaics. " * 25 + "\n\n") * 25
    target = "Unit 2A: The Lotus Leaf Effect. Water beads up at contact angles near 160 degrees and rolls off.\n\n"
    full_doc = intro + filler + target + filler

    assert len(full_doc) > 30000
    excerpt = select_relevant_file_excerpt(full_doc, "What is the lotus leaf water contact angle?", max_chars=4000)
    assert "160 degrees" in excerpt
    assert "Unit 0: Introduction" in excerpt


@pytest.mark.parametrize("prompt", [
    "elaborate",
    "Expand this report with more detail",
    "Make the report shorter",
    "condense the report",
])
def test_router_agent_routes_elaborate_expand_shorten_to_modify(prompt):
    history = [
        {"role": "user", "content": "Unit 2.pdf"},
        {"role": "report", "content": "Initial report body."},
    ]
    with patch("agents.router_agent.call_llm", side_effect=AssertionError("Should route deterministically")):
        res = router_agent({"topic": prompt, "conversation_history": history})
    assert res == {"intent": "modify"}


def test_modify_agent_uses_expanded_max_tokens_and_uploaded_file_context():
    captured = {}

    def fake_call_llm(prompt, system_prompt="", max_tokens=None):
        captured["prompt"] = prompt
        captured["max_tokens"] = max_tokens
        return "Expanded report content."

    history = [
        {"role": "user", "content": "Summarize\n\n--- UPLOADED FILES CONTENT ---\nLotus angle is 160 degrees."},
        {"role": "report", "content": "Short initial report."},
    ]
    with patch("agents.modify_agent.call_llm", side_effect=fake_call_llm):
        res = modify_agent({"topic": "Elaborate on the lotus angle", "conversation_history": history})

    assert captured["max_tokens"] >= 1800
    assert "160 degrees" in captured["prompt"]
    assert "Expanded report content." in res["report"]


def test_write_agent_uses_expanded_max_tokens():
    captured = {}

    def fake_call_llm(prompt, system_prompt="", max_tokens=None):
        captured["max_tokens"] = max_tokens
        return "Full research report with complete conclusion [1]."

    with patch("agents.write_agent.call_llm", side_effect=fake_call_llm):
        res = write_agent({
            "topic": "Solid-state batteries",
            "summary": "Solid electrolytes improve safety [1].",
            "search_results": [{"title": "Battery Study", "url": "https://example.org/bat", "content": "..."}],
        })

    assert captured["max_tokens"] >= 1800
    assert "Full research report" in res["report"]


def test_user_api_js_non_auth_errors_do_not_say_authentication_failed():
    api_js = Path("ui/user/js/api.js").read_text(encoding="utf-8")
    assert 'const isAuthEndpoint = endpoint.startsWith("/api/auth/")' in api_js
    assert 'Request failed (HTTP ${resp.status}). Please try again.' in api_js


def test_search_agent_skips_tavily_for_generic_file_only_prompt():
    state = {
        "topic": (
            "Analyze and summarize the uploaded documents to provide a comprehensive research report"
            "\n\n--- UPLOADED FILES CONTENT ---\n--- FILE: report.txt ---\nProject Helios achieved 94% efficiency."
        )
    }
    with patch("agents.search_agent.tavily.search", side_effect=AssertionError("Tavily should be skipped")):
        res = search_agent(state)
    assert res == {"search_results": []}


def test_search_agent_skips_tavily_for_uploaded_pdf_prompt():
    state = {
        "topic": (
            "Summarize the key topics in this uploaded PDF"
            "\n\n--- UPLOADED FILES CONTENT ---\n--- FILE: UNIT 1.pdf ---\nChapter 1: Operating Systems."
        )
    }
    with patch("agents.search_agent.tavily.search", side_effect=AssertionError("Tavily should be skipped")):
        res = search_agent(state)
    assert res == {"search_results": []}


def test_generate_with_files_returns_422_for_unreadable_empty_file():
    fake_user = SimpleNamespace(id="user-123", username="tester", email="tester@example.com")
    api_main.app.dependency_overrides[get_optional_user] = lambda: fake_user
    try:
        client = TestClient(api_main.app)
        resp = client.post(
            "/generate-with-files",
            data={"topic": "Summarize the key topics in this uploaded PDF"},
            files=[("files", ("empty.txt", BytesIO(b""), "text/plain"))],
        )
        assert resp.status_code == 422
        assert "Could not extract readable text" in resp.json()["detail"]
    finally:
        api_main.app.dependency_overrides.pop(get_optional_user, None)


def test_summarize_agent_and_answer_agent_use_uploaded_file_content():
    file_text = "--- FILE: helios.txt ---\nProject Helios achieved 94.2% thermal efficiency in 2025."
    combined = f"Summarize Project Helios\n\n--- UPLOADED FILES CONTENT ---\n{file_text}"
    q, f = split_topic_and_files(combined)
    assert q == "Summarize Project Helios"
    assert "94.2% thermal efficiency" in f

    captured_prompts = []

    def fake_call_llm(prompt, system_prompt="", **kwargs):
        captured_prompts.append(prompt)
        return "Project Helios achieved 94.2% thermal efficiency [1]."

    with patch("agents.summarize_agent.call_llm", side_effect=fake_call_llm):
        summarize_agent({
            "topic": combined,
            "search_results": [{"title": "Web Page", "url": "https://example.com", "content": "Unrelated web text"}],
        })
    assert "94.2% thermal efficiency" in captured_prompts[0]
    assert "Summarize Project Helios" in captured_prompts[0]

    history = [
        {"role": "user", "content": combined},
        {"role": "report", "content": "Initial report about Project Helios."},
    ]
    assert "94.2% thermal efficiency" in uploaded_files_context({"topic": "What efficiency?", "conversation_history": history})

    with patch("agents.answer_agent.call_llm", side_effect=fake_call_llm):
        answer_agent({
            "topic": "What efficiency did Project Helios achieve?",
            "conversation_history": history,
        })
    assert "94.2% thermal efficiency" in captured_prompts[1]


def test_generate_with_files_skips_cache_caps_size_and_persists_followup_history():
    fake_user = SimpleNamespace(id="user-123", username="tester", email="tester@example.com")
    history_store: dict[str, list[dict]] = {}
    saved_sessions: dict[str, dict] = {}
    saved_messages: list[dict] = []

    class FakeChatStore:
        def get_chat_session(self, user_id, session_id):
            return saved_sessions.get(session_id)

        def create_chat_session(self, user_id, title, session_id):
            saved_sessions[session_id] = {"id": session_id, "user_id": user_id, "title": title}

        def add_chat_message(self, session_id, role, content, **kwargs):
            saved_messages.append({"session_id": session_id, "role": role, "content": content, **kwargs})

    class FakeUserAuthStorage:
        def log_activity(self, **kwargs):
            pass

    def fake_get_history(sid):
        return list(history_store.get(sid, []))

    def fake_append_turn(sid, entry):
        history_store.setdefault(sid, []).append(entry)

    pipeline_topics = []

    def fake_run_pipeline(topic, history=None, session_id=None):
        pipeline_topics.append((topic, len(history or [])))
        if history:
            return {
                "intent": "question",
                "report": "Follow-up answer referencing the uploaded document.",
                "search_results": [],
                "is_verified": True,
            }
        return {
            "intent": "new_research",
            "report": "Comprehensive research report based on the uploaded document. " * 3,
            "search_results": [{"title": "Doc Source", "url": "https://example.org/doc"}],
            "is_verified": True,
        }

    api_main.app.dependency_overrides[get_optional_user] = lambda: fake_user
    try:
        with (
            patch.object(api_main.parts, "get_history", side_effect=fake_get_history),
            patch.object(api_main.parts, "append_turn", side_effect=fake_append_turn),
            patch.object(api_main.parts, "run_pipeline", side_effect=fake_run_pipeline),
            patch.object(api_main.parts, "check_cache", side_effect=AssertionError("check_cache must be skipped when files are uploaded")),
            patch.object(api_main.parts, "save_to_ltm", return_value=None),
            patch("api.main.check_input", return_value=(True, "ok")),
            patch("api.main.check_output", return_value=(True, "ok")),
            patch("api.main.grade_report", return_value={"overall": 8, "relevance": 8, "accuracy": 8, "clarity": 8}),
            patch("api.main.get_chat_review_storage", return_value=FakeChatStore()),
            patch("api.main.get_user_auth_storage", return_value=FakeUserAuthStorage()),
        ):
            client = TestClient(api_main.app)
            huge_text = ("Important research data. " * 1000).encode("utf-8")
            resp1 = client.post(
                "/generate-with-files",
                data={"topic": "Analyze and summarize the uploaded documents"},
                files=[("files", ("notes.txt", BytesIO(huge_text), "text/plain"))],
            )
            assert resp1.status_code == 200, resp1.text
            body1 = resp1.json()
            sid = body1["session_id"]
            assert body1["cached"] is False
            assert "Comprehensive research report" in body1["report"]
            assert len(pipeline_topics[0][0]) <= api_main.MAX_UPLOADED_FILE_CHARS + 300
            assert f"user:{fake_user.id}:{sid}" in history_store
            assert sid in saved_sessions
            assert len(saved_messages) == 2

            # Follow-up question on the same session_id should see the prior report in history
            resp2 = client.post(
                "/generate",
                json={"topic": "What did the document say about data?", "session_id": sid},
            )
            assert resp2.status_code == 200, resp2.text
            body2 = resp2.json()
            assert body2["intent"] == "question"
            assert "Follow-up answer" in body2["report"]
            assert pipeline_topics[1][1] == 2
    finally:
        api_main.app.dependency_overrides.pop(get_optional_user, None)
