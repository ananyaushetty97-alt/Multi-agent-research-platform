"""
Regression tests for Group 2 fixes:
1. MetricsService() and TraceService() default-storage instantiation without NameError.
2. #humanReviewModal HTML/JS wiring in ui/admin/index.html and ui/admin/js/admin-app.js.
3. End-to-end POST + GET /admin/quality/human-reviews persistence and validation (no mocks).
"""
import os
import pathlib
import re
import subprocess
import sys

from admin_backend.routes import quality_routes
from admin_backend.services.metrics_service import MetricsService
from admin_backend.services.quality_service import QualityService
from admin_backend.services.trace_service import TraceService
from admin_backend.models.traces import AgentStepType, RequestOutcome


REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
ADMIN_INDEX = REPO_ROOT / "ui" / "admin" / "index.html"
ADMIN_APP_JS = REPO_ROOT / "ui" / "admin" / "js" / "admin-app.js"
USER_INDEX = REPO_ROOT / "ui" / "user" / "index.html"
USER_APP_JS = REPO_ROOT / "ui" / "user" / "js" / "app.js"


def test_metrics_and_trace_services_instantiate_without_args():
    """Calling MetricsService() and TraceService() with no arguments must not raise NameError."""
    metrics_svc = MetricsService()
    metrics_svc.record_request(
        request_id="req-g2-1",
        endpoint="/generate",
        method="POST",
        status_code=200,
        duration_ms=42.5,
    )
    summary = metrics_svc.get_summary(time_range="all")
    assert summary.total_requests == 1
    assert summary.successful_requests == 1

    trace_svc = TraceService()
    collector = trace_svc.start_trace("req-g2-trace", "sess-g2", "Group 2 verification")
    with collector.step(AgentStepType.SEARCH) as step:
        step.summary_excerpt = "Searched sources"
    trace = collector.complete(outcome=RequestOutcome.SUCCESS, sources_count=3, overall_score=9.0)
    assert trace.request_id == "req-g2-trace"
    stored = trace_svc.get_trace("req-g2-trace")
    assert stored is not None
    assert stored.topic_preview == "Group 2 verification"


def test_admin_human_review_modal_dom_and_js_contract():
    """
    Verify ui/admin/index.html defines #humanReviewModal and all element IDs referenced
    by AdminController.openHumanReviewModal() and submitHumanReview() in admin-app.js.
    """
    html = ADMIN_INDEX.read_text(encoding="utf-8")
    js = ADMIN_APP_JS.read_text(encoding="utf-8")

    # Button trigger + modal container + close controls + quality table body
    assert 'onclick="AdminController.openHumanReviewModal()"' in html
    assert 'id="humanReviewModal"' in html
    assert 'id="qualityHumanReviewsTableBody"' in html

    # Form and input IDs expected by submitHumanReview() in admin-app.js
    required_ids = [
        "humanReviewForm",
        "hrTopicInput",
        "hrRelInput",
        "hrAccInput",
        "hrClaInput",
        "hrNotesInput",
        "hrRerunCheckbox",
    ]
    for elem_id in required_ids:
        assert f'id="{elem_id}"' in html, f"Missing element id={elem_id} in ui/admin/index.html"
        assert elem_id in js, f"Expected element id={elem_id} to be wired in ui/admin/js/admin-app.js"

    # Modal close buttons inside #humanReviewModal
    modal_section_match = re.search(
        r'id="humanReviewModal".*?(?=<!--\s*=+\s*MODAL|\Z)', html, flags=re.DOTALL
    )
    assert modal_section_match is not None
    modal_html = modal_section_match.group(0)
    assert "data-close-modal" in modal_html
    assert 'type="submit"' in modal_html

    # Dead/broken table & button references should not remain
    assert "humanReviewsTableBody" not in js
    assert "open-human-modal-btn" not in js


def test_user_ui_removes_duplicate_human_review_button_keeps_review_flow():
    """User mode should not show the duplicate Human Review button/modal while keeping Review."""
    user_html = USER_INDEX.read_text(encoding="utf-8")
    user_js = USER_APP_JS.read_text(encoding="utf-8")

    assert "btn-human-review" not in user_html
    assert "humanReviewModal" not in user_html
    assert "btn-human-review" not in user_js
    assert "humanReviewModal" not in user_js
    assert "openHumanReviewModal" not in user_js

    # Primary Review button and modal backed by /api/reviews must remain intact
    assert 'id="btn-review-main-report"' in user_html
    assert 'id="review-modal-backdrop"' in user_html


def test_human_review_route_roundtrip_without_mocks(client, admin_token, tmp_path, monkeypatch):
    """
    Exercise POST /admin/quality/human-reviews and GET /admin/quality/human-reviews
    end-to-end via TestClient + real QualityService (isolated temp JSONL path).
    """
    svc = QualityService(
        log_path=str(tmp_path / "scores.jsonl"),
        human_reviews_path=str(tmp_path / "human_reviews.jsonl"),
        postgres_dsn=os.getenv("POSTGRES_DSN", ""),
    )
    monkeypatch.setattr(quality_routes, "quality_service", svc)

    headers = {"Authorization": f"Bearer {admin_token}"}
    payload = {
        "topic": "Solid-state battery electrolytes",
        "relevance": 9,
        "accuracy": 8,
        "clarity": 10,
        "feedback_notes": "Accurate citations and clear synthesis.",
        "flagged_for_rerun": True,
    }

    post_resp = client.post("/admin/quality/human-reviews", json=payload, headers=headers)
    assert post_resp.status_code == 200, post_resp.text
    created = post_resp.json()
    assert created["topic"] == payload["topic"]
    assert created["relevance"] == 9
    assert created["accuracy"] == 8
    assert created["clarity"] == 10
    assert created["overall"] == 9.0
    assert created["flagged_for_rerun"] is True
    assert created["reviewed"] is True

    list_resp = client.get("/admin/quality/human-reviews", headers=headers)
    assert list_resp.status_code == 200, list_resp.text
    items = list_resp.json()
    assert any(item["review_id"] == created["review_id"] for item in items)

    # Validation check matching HTML min/max=1..10
    bad_resp = client.post(
        "/admin/quality/human-reviews",
        json={**payload, "relevance": 11},
        headers=headers,
    )
    assert bad_resp.status_code == 422
