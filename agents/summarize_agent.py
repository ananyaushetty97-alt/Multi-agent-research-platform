from gateway.llm_gateway import call_llm
from graph.state import ResearchState
from agents.history_utils import split_topic_and_files, select_relevant_file_excerpt


def summarize_agent(state: ResearchState) -> dict:
    results = state.get("search_results") or []
    user_query, files_content = split_topic_and_files(state["topic"])
    sources_text = "\n\n".join(
        f"[Source {i + 1}] {r['title']} ({r['url']})\n{r['content'][:1500]}"
        for i, r in enumerate(results)
    )

    if files_content:
        excerpt = select_relevant_file_excerpt(files_content, user_query, max_chars=9000)
        web_section = (
            f"\n\nExternal Web Sources (cite as [1], [2], etc. when used):\n{sources_text}"
            if sources_text else ""
        )
        prompt = f"""User Request: {user_query}

Uploaded Document Content:
{excerpt}{web_section}

Summarize the key facts, findings, and details from the uploaded document(s) that directly address the user request.
If external web sources are also provided above and used, cite them with [N]."""
        summary = call_llm(
            prompt,
            system_prompt="You are an expert research analyst who accurately summarizes uploaded documents and any supporting sources.",
        )
        return {"summary": summary}

    if not results:
        prompt = f"Summarize key verified facts about: {state['topic']}. Present each point clearly."
        summary = call_llm(
            prompt,
            system_prompt="You are an expert research analyst who provides factual, balanced overviews.",
        )
        return {"summary": summary}

    prompt = f"""Summarize the key facts from the sources below.
After every fact, note which source it came from using its number, like [1] or [2][3].
Only use information that appears in the sources.

{sources_text}"""

    summary = call_llm(
        prompt,
        system_prompt="You are an expert summarizer who always tracks which source each fact came from.",
    )
    return {"summary": summary}