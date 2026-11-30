import re

SOURCES_HEADING = "## Sources"

# Segments that must never be rewritten as citations: fenced code, inline code, markdown links.
_PROTECTED_RE = re.compile(
    r"(```[\s\S]*?```|`[^`\n]+`|\[[^\]]+\]\([^)]+\))"
)

# Matches bracketed citation groups like [1], [ 2 ], [1, 2], [1; 2; 3], [1-3], [1–3].
_CITATION_BRACKET_RE = re.compile(
    r"\[\s*(\d+(?:(?:\s*[,;\s]\s*|\s*[-–]\s*)\d+)*)\s*\]"
)

# Matches adjacent citation chips separated by optional spaces, e.g. [2][1] or [1] [3].
_ADJACENT_CITATIONS_RE = re.compile(r"\[\d+\](?:\s*\[\d+\])+")


def _parse_citation_tokens(inner: str, max_source: int) -> list[int] | None:
    """Parse bracket contents into 1-based source numbers, or None if not a citation."""
    nums: list[int] = []
    for part in re.split(r"[,;\s]+", inner.strip()):
        if not part:
            continue
        range_match = re.fullmatch(r"(\d+)\s*[-–]\s*(\d+)", part)
        if range_match:
            a, b = int(range_match.group(1)), int(range_match.group(2))
            if 1 <= a < b <= max_source and (b - a) <= 10:
                nums.extend(range(a, b + 1))
            else:
                return None
        elif part.isdigit():
            val = int(part)
            # Large numbers like [2024] are likely years/labels, not source citations.
            if val >= 1000 and val > max_source:
                return None
            nums.append(val)
        else:
            return None
    return nums if nums else None


def _get_cited_numbers(report: str) -> set[int]:
    """Extract all citation numbers from the report text."""
    cited_numbers = set()
    for match in re.finditer(r'\[\s*(\d+(?:[,;\s]+\d+)*)\s*\]', report):
        for num_str in re.split(r'[,;\s]+', match.group(1)):
            if num_str.isdigit():
                cited_numbers.add(int(num_str))
    return cited_numbers


def normalize_citations(body: str, search_results) -> tuple[str, list]:
    """Normalize citation formatting and renumber citations continuously (1..k)
    in order of first appearance, reordering search_results to match.

    Returns (normalized_body, reordered_search_results).
    """
    results = list(search_results or [])
    clean_body = strip_sources(body or "")
    if not results or not clean_body:
        return clean_body, results

    max_source = len(results)
    segments = _PROTECTED_RE.split(clean_body)

    # Pass 1: collect valid cited source numbers in order of first appearance.
    mapping: dict[int, int] = {}
    for idx in range(0, len(segments), 2):
        for match in _CITATION_BRACKET_RE.finditer(segments[idx]):
            parsed = _parse_citation_tokens(match.group(1), max_source)
            if parsed is None:
                continue
            for n in parsed:
                if 1 <= n <= max_source and n not in mapping:
                    mapping[n] = len(mapping) + 1

    if not mapping:
        return clean_body, results

    # Pass 2: rewrite citation brackets using the continuous mapping and clean clusters.
    def _replace_bracket(match: re.Match) -> str:
        parsed = _parse_citation_tokens(match.group(1), max_source)
        if parsed is None:
            return match.group(0)
        mapped = sorted({mapping[n] for n in parsed if n in mapping})
        return "".join(f"[{k}]" for k in mapped)

    def _merge_adjacent(match: re.Match) -> str:
        nums = sorted({int(x) for x in re.findall(r"\[(\d+)\]", match.group(0))})
        return "".join(f"[{n}]" for n in nums)

    for idx in range(0, len(segments), 2):
        seg = _CITATION_BRACKET_RE.sub(_replace_bracket, segments[idx])
        seg = _ADJACENT_CITATIONS_RE.sub(_merge_adjacent, seg)
        # Clean stray spaces before punctuation if an invalid citation was removed.
        seg = re.sub(r"[ \t]+([.,;:!?])", r"\1", seg)
        segments[idx] = seg

    normalized_body = "".join(segments)

    cited_indices = [old_n - 1 for old_n, _ in sorted(mapping.items(), key=lambda kv: kv[1])]
    uncited_indices = [i for i in range(max_source) if (i + 1) not in mapping]
    reordered_results = [results[i] for i in cited_indices + uncited_indices]

    return normalized_body, reordered_results


def finalize_report_citations(report: str, search_results) -> tuple[str, list]:
    """Normalize citations in report body, reorder search_results, and rebuild Sources."""
    normalized_body, reordered_results = normalize_citations(report, search_results)
    if not reordered_results:
        return normalized_body, reordered_results
    return normalized_body + sources_block(reordered_results, normalized_body), reordered_results


def sources_block(search_results, report: str = "") -> str:
    """Builds the 'Sources' list from only the cited search results."""
    results = search_results or []
    if not results:
        return ""

    cited_numbers = _get_cited_numbers(report)

    # If no citations found, include all sources as fallback
    if not cited_numbers:
        lines = [
            f"- [{i + 1}] {r.get('title') or r.get('url')} — {r.get('url')}"
            for i, r in enumerate(results)
        ]
    else:
        # Only include sources that were actually cited
        lines = [
            f"- [{i + 1}] {r.get('title') or r.get('url')} — {r.get('url')}"
            for i, r in enumerate(results)
            if (i + 1) in cited_numbers
        ]

    return f"\n\n{SOURCES_HEADING}\n" + "\n".join(lines)


def strip_sources(report: str) -> str:
    """Removes the Sources section so the AI only sees/edits the body."""
    if not report:
        return ""
    idx = report.rfind(SOURCES_HEADING)
    return report[:idx].rstrip() if idx != -1 else report


def with_sources(body: str, search_results) -> str:
    """Body + Sources list. Safe to call twice (it strips any old list first).
    Only includes sources that are actually cited in the body."""
    return strip_sources(body) + sources_block(search_results, body)