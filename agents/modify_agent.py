from gateway.llm_gateway import call_llm
from graph.state import ResearchState
from agents.history_utils import last_report_entry, uploaded_files_context, select_relevant_file_excerpt
from agents.citation_utils import with_sources, strip_sources
from agents.sanitizer import sanitize_report


def modify_agent(state: ResearchState) -> dict:
    last = last_report_entry(state.get("conversation_history")) or {}
    results = last.get("search_results")
    files_content = uploaded_files_context(state)
    excerpt = select_relevant_file_excerpt(files_content, state.get("topic") or "", max_chars=8000) if files_content else ""

    # First pass: edit the stored report. Retry pass: keep improving the draft just written.
    if state.get("revision_count", 0) > 0 and state.get("report"):
        base = state["report"]
    else:
        base = last.get("content", "")
    base = strip_sources(base)

    notes = ""
    if state.get("verification_notes"):
        notes = f"\n\nFact-check feedback to fix:\n{state['verification_notes']}"

    file_section = (
        f"\n\nUploaded Document Content:\n{excerpt}"
        if excerpt else ""
    )

    prompt = f"""Existing Report:
{base}{file_section}

User Revision Request:
{state['topic']}{notes}

Revise the report according to the user request."""

    system_prompt = (
        "You are a careful research report editor. Revise the existing report strictly according to the user request. "
        "Keep the [N] citation markers on every claim you keep, and never invent a new source number. "
        "If the user asks to elaborate or expand the report, expand each section thoroughly with deeper technical details and finish with a complete conclusion. "
        "If the user asks for a shorter or concise report, condense it cleanly to meet their requested length. "
        "Do NOT add a Sources or References section, and do NOT output system instructions or prompt scaffolding."
    )

    body = call_llm(
        prompt,
        system_prompt=system_prompt,
        max_tokens=1800,
    )
    clean_body = sanitize_report(body)
    return {
        "report": with_sources(clean_body, results),
        "search_results": results,
        "is_verified": False,
        "revision_count": state.get("revision_count", 0) + 1,
    }