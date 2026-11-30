from agents.citation_utils import (
    finalize_report_citations,
    normalize_citations,
    with_sources,
)
from api.main import _sources_from
from graph.pipeline import finalize_citations


def _sample_results(n=5):
    return [
        {"title": f"Source {i}", "url": f"https://example.com/{i}", "content": f"Body {i}"}
        for i in range(1, n + 1)
    ]


def test_continuous_renumbering_in_order_of_first_appearance():
    results = _sample_results(5)
    raw = (
        "# Report\n\n"
        "First claim [4]. Second claim [2]. Repeated [4] and third [5].\n\n"
        "## Sources\n"
        "- [2] Source 2 — https://example.com/2\n"
        "- [4] Source 4 — https://example.com/4\n"
        "- [5] Source 5 — https://example.com/5\n"
    )

    report, reordered = finalize_report_citations(raw, results)
    body, sources_section = report.split("\n\n## Sources\n")

    assert body == (
        "# Report\n\n"
        "First claim [1]. Second claim [2]. Repeated [1] and third [3]."
    )
    assert sources_section.splitlines() == [
        "- [1] Source 4 — https://example.com/4",
        "- [2] Source 2 — https://example.com/2",
        "- [3] Source 5 — https://example.com/5",
    ]
    assert [r["title"] for r in reordered[:3]] == ["Source 4", "Source 2", "Source 5"]
    # Uncited sources are preserved after cited ones for future modify/verify turns
    assert len(reordered) == 5

    api_sources = _sources_from(reordered, report)
    assert [s["n"] for s in api_sources] == [1, 2, 3]
    assert [s["title"] for s in api_sources] == ["Source 4", "Source 2", "Source 5"]


def test_normalizes_multi_citations_duplicates_and_out_of_range():
    results = _sample_results(5)
    raw = (
        "Claim A [5, 2]. Claim B [ 2 ; 4 ]. Claim C [1-3]. "
        "Dupes [5][5] and [4] [2]. Hallucinated [99]."
    )

    body, reordered = normalize_citations(raw, results)

    # First appearance order: 5->1, 2->2, 4->3, 1->4, 3->5
    assert body == (
        "Claim A [1][2]. Claim B [2][3]. Claim C [2][4][5]. "
        "Dupes [1] and [2][3]. Hallucinated."
    )
    assert [r["title"] for r in reordered] == [
        "Source 5",
        "Source 2",
        "Source 4",
        "Source 1",
        "Source 3",
    ]


def test_preserves_code_links_and_years():
    results = _sample_results(3)
    raw = (
        "In [2024] and [2020-2024], see [this link](https://example.com/3) "
        "and `arr[3]` and:\n"
        "```python\nx = items[3]\n```\n"
        "Actual citation [3]."
    )

    body, reordered = normalize_citations(raw, results)

    assert "[2024]" in body
    assert "[2020-2024]" in body
    assert "[this link](https://example.com/3)" in body
    assert "`arr[3]`" in body
    assert "x = items[3]" in body
    assert body.endswith("Actual citation [1].")
    assert reordered[0]["title"] == "Source 3"


def test_idempotent_and_fallback_when_no_citations():
    results = _sample_results(3)
    body_no_cite = "General overview without inline brackets."
    final_no_cite, reordered_no_cite = finalize_report_citations(body_no_cite, results)
    assert [s["n"] for s in _sources_from(reordered_no_cite, final_no_cite)] == [1, 2, 3]

    draft = with_sources("Point one [3]. Point two [1].", results)
    once_report, once_results = finalize_report_citations(draft, results)
    twice_report, twice_results = finalize_report_citations(once_report, once_results)
    assert once_report == twice_report
    assert once_results == twice_results


def test_pipeline_finalize_citations_node():
    results = _sample_results(4)
    out = finalize_citations({
        "report": "Fact [4] and [2].",
        "search_results": results,
    })
    assert "Fact [1] and [2]." in out["report"]
    assert "- [1] Source 4" in out["report"]
    assert "- [2] Source 2" in out["report"]
    assert [r["title"] for r in out["search_results"][:2]] == ["Source 4", "Source 2"]
