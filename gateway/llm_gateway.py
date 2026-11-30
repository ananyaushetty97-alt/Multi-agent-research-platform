import os
import time
import logging
import contextvars
from typing import Dict, List, Any, Optional
from groq import Groq
from ollama import Client as OllamaClient
from dotenv import load_dotenv

load_dotenv()

log = logging.getLogger("gateway")

def get_groq_model() -> str:
    return os.environ.get("GROQ_MODEL", "qwen/qwen3.8-27b")

def get_ollama_model() -> str:
    return os.environ.get("OLLAMA_MODEL", "qwen2.5:7b")

GROQ_MODEL = get_groq_model()
OLLAMA_MODEL = get_ollama_model()

log.info("LLM Gateway initialized: GROQ_MODEL=%s, OLLAMA_MODEL=%s", GROQ_MODEL, OLLAMA_MODEL)

groq_client = Groq(api_key=os.environ.get("GROQ_API_KEY"), max_retries=1, timeout=20.0)
ollama_client = OllamaClient(host=os.environ.get("OLLAMA_URL", "http://localhost:11434"), timeout=3.0)

# Request-scoped telemetry context variable
_active_request_llm_telemetry: contextvars.ContextVar[Optional[List[Dict[str, Any]]]] = contextvars.ContextVar(
    "_active_request_llm_telemetry", default=None
)


def start_llm_request_session():
    """Initialize a clean LLM telemetry collection buffer for the current request context."""
    _active_request_llm_telemetry.set([])


def record_call_telemetry(data: Dict[str, Any]):
    """Record single LLM invocation telemetry into the active request context."""
    buf = _active_request_llm_telemetry.get()
    if buf is not None:
        buf.append(data)


def get_llm_request_telemetry() -> Dict[str, Any]:
    """
    Summarize LLM execution metadata for the current request:
    - Which model actually executed the work
    - Whether fallback was triggered and from/to which model
    - Total, prompt, and completion token consumption
    - Cost estimation
    """
    calls = _active_request_llm_telemetry.get() or []
    groq_mod = get_groq_model()
    ollama_mod = get_ollama_model()
    if not calls:
        return {
            "provider": "groq",
            "model": groq_mod,
            "actual_model": groq_mod,
            "fallback_used": False,
            "fallback_details": None,
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "total_tokens": 0,
            "estimated_cost_usd": 0.0,
            "calls": [],
        }

    total_prompt = sum(c.get("prompt_tokens", 0) for c in calls)
    total_completion = sum(c.get("completion_tokens", 0) for c in calls)
    total_tokens = sum(c.get("total_tokens", 0) for c in calls)
    any_fallback = any(c.get("fallback_used", False) for c in calls)

    # Determine dominant/latest working model
    last_call = calls[-1]
    actual_model = last_call.get("model", groq_mod)
    actual_provider = last_call.get("provider", "groq")

    fallback_details = None
    if any_fallback:
        reasons = [c.get("fallback_reason") for c in calls if c.get("fallback_reason")]
        fallback_details = f"Groq ({groq_mod}) failed: {reasons[0] if reasons else 'Unspecified error'} -> Fallback to Ollama ({ollama_mod})"

    # Cost estimate (approx $0.05 per 1M tokens on Groq, $0.00 local Ollama)
    cost = 0.0
    for c in calls:
        if c.get("provider") == "groq":
            cost += round((c.get("total_tokens", 0) / 1_000_000) * 0.05, 6)

    return {
        "provider": actual_provider,
        "model": actual_model,
        "actual_model": actual_model,
        "fallback_used": any_fallback,
        "fallback_details": fallback_details,
        "prompt_tokens": total_prompt,
        "completion_tokens": total_completion,
        "total_tokens": total_tokens,
        "estimated_cost_usd": round(cost, 6),
        "calls": calls,
    }


def _call_groq(prompt: str, system_prompt: str, max_tokens: Optional[int] = None) -> str:
    start_time = time.perf_counter()
    lower_p = prompt.lower()
    lower_s = system_prompt.lower()
    # Dynamic token budgeting to respect Groq OTPM limits (1000 OTPM on free tier)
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

    last_error = None
    for model_name in candidate_models:
        try:
            response = groq_client.chat.completions.create(
                model=model_name,
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": prompt}
                ],
                temperature=0.1,  # was 0.3
                max_tokens=actual_max,
            )
            choice_msg = response.choices[0].message
            content = choice_msg.content or ""
            if not content.strip() and getattr(choice_msg, "reasoning", None):
                content = choice_msg.reasoning or ""
            if not content.strip():
                log.warning("Groq model %s returned empty text, trying next candidate...", model_name)
                continue

            duration_ms = round((time.perf_counter() - start_time) * 1000, 2)

            # Token counting
            usage = getattr(response, "usage", None)
            prompt_tokens = getattr(usage, "prompt_tokens", None) or max(1, len(prompt) // 4)
            completion_tokens = getattr(usage, "completion_tokens", None) or max(1, len(content) // 4)
            total_tokens = getattr(usage, "total_tokens", None) or (prompt_tokens + completion_tokens)

            record_call_telemetry({
                "provider": "groq",
                "model": model_name,
                "fallback_used": (model_name != primary_model),
                "fallback_reason": f"Fallback from {primary_model} to {model_name}" if model_name != primary_model else None,
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": total_tokens,
                "duration_ms": duration_ms,
            })

            log.info(
                "LLM call SUCCESS: provider=groq, model=%s (primary=%s, tokens=%d, duration=%.2fms)",
                model_name, primary_model, total_tokens, duration_ms
            )

            return content
        except Exception as e:
            last_error = e
            log.warning("Groq model %s failed: %s. Attempting fallback model...", model_name, e)
            continue

    raise last_error or RuntimeError("All Groq candidate models failed to return content.")


def _call_ollama(prompt: str, system_prompt: str, fallback_reason: Optional[str] = None, max_tokens: Optional[int] = None) -> str:
    start_time = time.perf_counter()
    opts = {"num_predict": max_tokens} if max_tokens else None
    active_ollama_model = get_ollama_model()
    response = ollama_client.chat(
        model=active_ollama_model,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": prompt}
        ],
        options=opts
    )
    content = response.get("message", {}).get("content", "")
    duration_ms = round((time.perf_counter() - start_time) * 1000, 2)

    prompt_tokens = response.get("prompt_eval_count") or max(1, len(prompt) // 4)
    completion_tokens = response.get("eval_count") or max(1, len(content) // 4)
    total_tokens = prompt_tokens + completion_tokens

    record_call_telemetry({
        "provider": "ollama",
        "model": active_ollama_model,
        "fallback_used": fallback_reason is not None,
        "fallback_reason": fallback_reason,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": total_tokens,
        "duration_ms": duration_ms,
    })

    return content


def call_llm(prompt: str, system_prompt: str = "You are a helpful research assistant.", max_tokens: Optional[int] = None) -> str:
    """
    Every agent calls this. Tries Groq (Qwen, cloud, fast) first.
    Falls back to Ollama (Qwen, local) if Groq fails for any reason
    (rate limit, network issue, outage, bad API key, etc).
    """
    try:
        return _call_groq(prompt, system_prompt, max_tokens=max_tokens)
    except Exception as e:
        err_msg = str(e)
        print(f"[gateway] Groq call failed ({err_msg}), falling back to Ollama...")
        try:
            return _call_ollama(prompt, system_prompt, fallback_reason=err_msg, max_tokens=max_tokens)
        except Exception as e2:
            raise RuntimeError(f"Both Groq and Ollama failed. Groq error: {e}. Ollama error: {e2}")
