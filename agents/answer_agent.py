from gateway.llm_gateway import call_llm
from graph.state import ResearchState
from agents.history_utils import last_report_entry, uploaded_files_context, select_relevant_file_excerpt
from agents.citation_utils import strip_sources


def answer_agent(state: ResearchState) -> dict:
    last = last_report_entry(state.get("conversation_history")) or {}
    report = strip_sources(last.get("content", ""))
    files_content = uploaded_files_context(state)
    excerpt = select_relevant_file_excerpt(files_content, state.get("topic") or "", max_chars=9000) if files_content else ""
    file_section = (
        f"\n\nUploaded Document Content:\n{excerpt}"
        if excerpt else ""
    )

    prompt = f"""Based on this report{ ' and the uploaded document content' if files_content else '' }:

{report}{file_section}

Answer this question: "{state['topic']}"

If neither the report nor the uploaded document contains enough information, say so instead of guessing.
Keep the [N] citation markers on facts you use from the report."""

    answer = call_llm(prompt, system_prompt="You answer strictly from the provided report and any uploaded document content.")
    return {
        "report": answer,
        "search_results": last.get("search_results"),
        "is_verified": True,
        "revision_count": 0,
    }