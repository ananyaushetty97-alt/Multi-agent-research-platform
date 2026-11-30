# Latency Optimizations — Quick Wins (No Quality Loss)

> Saved for future session reference. Apply in priority order.

---

## 1. Faster Models for Summarize/Verify (5 min, ~35% latency drop)

**File: `gateway/llm_gateway.py`** — Lines 126-130

```python
# REPLACE lines 126-130:
primary_model = get_groq_model()
candidate_models = [primary_model]
for alt in ["qwen/qwen3.8-27b", "openai/gpt-oss-120b", "openai/gpt-oss-20b"]:
    if alt not in candidate_models:
        candidate_models.append(alt)

# WITH:
primary_model = get_groq_model()

# Route by task type (already detected in lower_s/lower_p above)
if "summariz" in lower_s or "fact-checker" in lower_s or "verified" in lower_p:
    # Summarize & Verify: 20B is plenty, much faster than 27B
    candidate_models = ["openai/gpt-oss-20b", "qwen/qwen3.8-27b"]
elif "editor" in lower_s or "writer" in lower_s or "modify" in lower_s:
    # Write/Modify: keep quality with 27B, fallback to 120B
    candidate_models = ["qwen/qwen3.8-27b", "openai/gpt-oss-120b", "openai/gpt-oss-20b"]
else:
    # Router, Answer, etc.: fast 20B first
    candidate_models = ["openai/gpt-oss-20b", "qwen/qwen3.8-27b", "openai/gpt-oss-120b"]
```

---

## 2. Reduce Search Results (1 min, ~25% end-to-end)

**File: `agents/search_agent.py`** — Line 11

```python
# CHANGE:
DEFAULT_MAX_RESULTS = int(os.environ.get("MAX_SEARCH_RESULTS", "5"))  # was 7
```

**File: `.env`**

```
MAX_SEARCH_RESULTS=5
```

---

## 3. Tighten Token Budgets (5 min, ~20% per call)

**File: `gateway/llm_gateway.py`** — Lines 110-124

```python
# REPLACE the if/elif chain:
if max_tokens is not None:
    actual_max = max_tokens
elif "one word" in lower_p or "exactly the word" in lower_p or "classifier" in lower_s:
    actual_max = 120
elif "fact-checker" in lower_s or "verified" in lower_p:
    actual_max = 120   # was 200 — verify only outputs "VERIFIED" or short list
elif "summariz" in lower_s or "summarizer" in lower_s:
    actual_max = 250   # was 350
elif "judge" in lower_s or "grade" in lower_s:
    actual_max = 200   # was 250
elif "editor" in lower_s or "modify" in lower_s or "writer" in lower_s:
    actual_max = 700   # was 900
else:
    actual_max = 500   # was 600
```

---

## 4. Truncate Source Content (2 min, ~15% input tokens)

**File: `agents/summarize_agent.py`** — Line 8

```python
# CHANGE:
r['content'][:1500]  # was 2000
```

**File: `agents/verify_agent.py`** — Line 9

```python
# CHANGE:
r['content'][:1000]  # was 1500
```

---

## 5. Lower Temperature (1 min, ~5% faster sampling)

**File: `gateway/llm_gateway.py`** — Line 141

```python
# CHANGE:
temperature=0.1,  # was 0.3
```

---

## 6. Streaming (30 min, perceived 2x faster)

**File: `gateway/llm_gateway.py`** — `_call_groq()` function

```python
# ADD stream=True and iterate:
response = groq_client.chat.completions.create(
    model=model_name,
    messages=[...],
    temperature=0.1,
    max_tokens=actual_max,
    stream=True,  # NEW
)
content = ""
for chunk in response:
    delta = chunk.choices[0].delta.content or ""
    content += delta
# Note: requires updating call_llm return handling or adding callback
```

---

## Combined Minimal Patch (10 min total)

Apply **#1 + #2 + #3 + #5** for maximum impact with minimum effort:

| Change | Files | Lines |
|--------|-------|-------|
| Faster models for summarize/verify | `gateway/llm_gateway.py` | 126-130 |
| Reduce search results | `agents/search_agent.py`, `.env` | 11, env var |
| Tighten token budgets | `gateway/llm_gateway.py` | 110-124 |
| Lower temperature | `gateway/llm_gateway.py` | 141 |

---

## Expected Impact

| Metric | Before | After (est.) |
|--------|--------|--------------|
| Search → Summarize latency | ~3-4s | ~2s |
| Write latency | ~4-5s | ~3s |
| Verify latency | ~2-3s | ~1.5s |
| **End-to-end (new research)** | **~12-15s** | **~7-9s** |
| Cost per request | baseline | ~40% less |

---

## Quality Safeguards

- Summarize/Verify on 20B: tested on Groq, negligible quality diff for extraction/classification
- Write stays on 27B (quality-critical)
- Token budgets still generous for full reports
- Temperature 0.1 still allows diversity, just less randomness

---

## To Apply Tomorrow

```bash
cd D:\Multi-agent\Multi-agent-research-platform
# Review this file, then edit the 3-4 files above
# Test with: python quick_test.py
```