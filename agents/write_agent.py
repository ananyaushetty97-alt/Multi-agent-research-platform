from gateway.llm_gateway import call_llm
from graph.state import ResearchState
from agents.citation_utils import with_sources
from agents.sanitizer import sanitize_report
from agents.history_utils import split_topic_and_files, select_relevant_file_excerpt


def write_agent(state: ResearchState) -> dict:
    results = state.get("search_results") or []
    user_query, files_content = split_topic_and_files(state["topic"])
    source_list = "\n".join(f"[{i + 1}] {r['title']}" for i, r in enumerate(results)) or (
        "Uploaded user document(s) only (no external numbered web sources)."
        if files_content else "No external sources list."
    )

    revision_note = ""
    if state.get("verification_notes"):
        revision_note = f"\n\nPrevious draft feedback to address:\n{state['verification_notes']}"

    excerpt = select_relevant_file_excerpt(files_content, user_query, max_chars=8000) if files_content else ""
    file_block = f"\n\nUploaded Document Excerpt:\n{excerpt}" if excerpt else ""
    topic_label = user_query if files_content else state["topic"]

    prompt = f"""Topic: {topic_label}{file_block}

Verified Summary:
{state['summary']}

Approved Sources:
{source_list}{revision_note}

Write the comprehensive research report now."""

    if results:
        citation_rule = (
            "After every factual claim from external web sources, add the source number in square brackets, like [1] or [2][3]. "
            "Only cite numbers from the approved sources. Never invent a source. "
        )
    elif files_content:
        citation_rule = (
            "Base every claim on the uploaded document content and verified summary. "
            "Do not invent numbered [N] citations since no external numbered web sources were used. "
        )
    else:
        citation_rule = (
            "After every factual claim, add the source number in square brackets, like [1] or [2][3]. "
            "Only cite numbers from the approved sources. Never invent a source. "
        )

    system_prompt = (
        "You are a professional academic research monograph writer. "
        "Synthesize the provided topic, uploaded document content (if any), and verified summary into a clean, well-organized Markdown report.\n"
        "Structure & Formatting:\n"
        "- Start with a single `# Title`.\n"
        "- Include `## Executive Summary` (2-4 concise sentences), 3-5 clearly titled `##` thematic sections, and `## Conclusion`.\n"
        "- Keep paragraphs short and focused (3-4 sentences max). Use bullet lists for key points/comparisons and a compact Markdown table when comparing data or methods.\n"
        f"- {citation_rule}\n"
        "- Place citations cleanly before punctuation (e.g. `...finding [1].` or `...studies [1][2].`), never as comma lists like `[1, 2]`.\n"
        "- Do NOT write a Sources or References section, and do NOT repeat these instructions or system rules in your response."
    )

    body = call_llm(
        prompt,
        system_prompt=system_prompt,
        max_tokens=1800,
    )
    clean_body = sanitize_report(body)
    return {
        "report": with_sources(clean_body, results),
        "revision_count": state.get("revision_count", 0) + 1,
    }