import re

UPLOADED_FILES_MARKER = "--- UPLOADED FILES CONTENT ---"

_STOPWORDS = {
    "the", "and", "for", "that", "this", "with", "from", "are", "was", "were",
    "what", "when", "where", "which", "who", "whom", "whose", "why", "how",
    "about", "into", "over", "after", "before", "between", "under", "above",
    "does", "did", "have", "has", "had", "can", "could", "would", "should",
    "will", "shall", "may", "might", "must", "not", "but", "all", "any",
    "each", "every", "both", "few", "more", "most", "other", "some", "such",
    "only", "own", "same", "than", "too", "very", "just", "also", "then",
    "uploaded", "file", "files", "document", "documents", "pdf", "report",
    "explain", "summarize", "describe", "tell", "give", "provide", "please",
}


def last_report_entry(history):
    """The most recent full report in the conversation (not Q&A answers)."""
    return next((h for h in reversed(history or []) if h.get("role") == "report"), None)


def split_topic_and_files(topic: str | None) -> tuple[str, str]:
    """Split a combined topic string into (user_query, uploaded_files_content)."""
    text = (topic or "").strip()
    if UPLOADED_FILES_MARKER not in text:
        return text, ""
    query_part, files_part = text.split(UPLOADED_FILES_MARKER, 1)
    return query_part.strip(), files_part.strip()


def uploaded_files_context(state: dict) -> str:
    """Return uploaded file content from current topic or earlier conversation turns."""
    _, files_content = split_topic_and_files(state.get("topic"))
    if files_content:
        return files_content
    for entry in reversed(state.get("conversation_history") or []):
        if entry.get("role") == "user":
            _, hist_files = split_topic_and_files(entry.get("content"))
            if hist_files:
                return hist_files
    return ""


def select_relevant_file_excerpt(files_content: str, query: str, max_chars: int = 9000) -> str:
    """Select the most query-relevant chunks of uploaded file text within max_chars."""
    text = (files_content or "").strip()
    if not text or len(text) <= max_chars:
        return text

    # Split into ~900-char chunks along paragraph/line boundaries
    paragraphs = [p.strip() for p in re.split(r"\n{2,}", text) if p.strip()]
    chunks: list[str] = []
    cur: list[str] = []
    cur_len = 0
    for para in paragraphs:
        if cur and cur_len + len(para) + 2 > 900:
            chunks.append("\n\n".join(cur))
            cur = [para]
            cur_len = len(para)
        else:
            cur.append(para)
            cur_len += len(para) + 2
    if cur:
        chunks.append("\n\n".join(cur))

    if len(chunks) <= 1:
        return text[:max_chars]

    keywords = [
        w for w in re.findall(r"[a-z0-9]{3,}", (query or "").lower())
        if w not in _STOPWORDS
    ]

    if not keywords:
        # Broad overview/summary request: sample evenly across start, middle, and end
        selected_idx: list[int] = []
        total_len = 0
        step = max(1, len(chunks) // max(1, max_chars // 900))
        for idx in range(0, len(chunks), step):
            if total_len + len(chunks[idx]) + 2 > max_chars:
                break
            selected_idx.append(idx)
            total_len += len(chunks[idx]) + 2
        return "\n\n".join(chunks[i] for i in selected_idx)

    scored: list[tuple[float, int]] = []
    for idx, ch in enumerate(chunks):
        low = ch.lower()
        # Reward distinct keyword coverage + term frequency
        distinct_hits = sum(1 for kw in set(keywords) if kw in low)
        freq_hits = sum(low.count(kw) for kw in set(keywords))
        score = distinct_hits * 10.0 + min(freq_hits, 10) * 0.5
        scored.append((score, idx))

    # Always include chunk 0 for document title/intro context, then highest-scoring chunks
    chosen = {0}
    used_chars = len(chunks[0])
    for score, idx in sorted(scored, key=lambda x: (-x[0], x[1])):
        if idx in chosen:
            continue
        if used_chars + len(chunks[idx]) + 6 > max_chars:
            continue
        chosen.add(idx)
        used_chars += len(chunks[idx]) + 6

    return "\n\n[...]\n\n".join(chunks[i] for i in sorted(chosen))