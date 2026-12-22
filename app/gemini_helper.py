"""Reusable Gemini API helper with automatic free-tier model discovery,
working-model caching, cooldowns, dead-model tracking, and JSON response parsing.

Aligned with SOCTrainer/Spidi gemini_helper, defaulting to `prefer_strong_models=False`
so fast/high-quota Lite and Gemma models are tried first.
Requires: google-genai>=1.0.0
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
from typing import Any

LOG = logging.getLogger(__name__)

GEMINI_MAX_CANDIDATES = 10
MIN_GEMINI_DEADLINE_MS = 10_000  # Gemini API rejects deadlines < 10s with 400 INVALID_ARGUMENT
DISCOVERY_CACHE_TTL_S = 600.0

_CLIENT_CACHE: dict[tuple[str, int], Any] = {}
# model -> unix time until which it is skipped (rate-limited)
_COOLDOWNS: dict[str, float] = {}
# Models that returned 404 / "no longer available" — never retry, even in last resort
_DEAD_MODELS: set[str] = set()
# key -> (expires_at, available_model_names)
_DISCOVERY_CACHE: dict[str, tuple[float, set[str]]] = {}


def _is_dead_model_error(exc: Exception) -> bool:
    code = str(getattr(exc, "code", None) or getattr(exc, "status_code", None) or "")
    msg = str(exc).lower().replace(" ", "").replace("_", "")
    return code == "404" or "nolongeravailable" in msg or "notfound" in msg


def _is_rate_limit(exc: Exception) -> bool:
    code = str(getattr(exc, "code", None) or getattr(exc, "status_code", None) or "")
    msg = str(exc).upper()
    return (
        code in {"429", "500", "503", "504", "404"}
        or "RESOURCE_EXHAUSTED" in msg
        or "QUOTA" in msg
        or "UNAVAILABLE" in msg
        or "NO LONGER AVAILABLE" in msg
        or "NOT_FOUND" in msg
        or "DEADLINE_EXCEEDED" in msg
        or "TIMED OUT" in msg
    )


def _mark_cooldown(model: str, exc: Exception) -> None:
    if _is_dead_model_error(exc):
        _DEAD_MODELS.add(model)
        _COOLDOWNS[model] = time.time() + 6 * 3600
        return
    msg = str(exc).lower().replace(" ", "").replace("_", "")
    daily = "perday" in msg or "limit:0" in msg  # no free quota => long cooldown
    overloaded = "unavailable" in msg or "highdemand" in msg or "deadlineexceeded" in msg or "timedout" in msg
    _COOLDOWNS[model] = time.time() + (6 * 3600 if daily else 90 if overloaded else 65)


def _cooling(model: str) -> bool:
    return model in _DEAD_MODELS or _COOLDOWNS.get(model, 0) > time.time()


EXCLUDED_MODEL_MARKERS = (
    "pro",
    "embedding",
    "imagen",
    "veo",
    "tts",
    "audio",
    "live",
    "robotics",
    "aqa",
    "learnlm",
    "deep-research",
    "image",
    "transcribe",
    "omni",
    "exp",
    "preview",
    "nano",
    "banana",
    "lyria",
    "antigravity",
    "computer",
    "translate",
)

FALLBACK_MODELS = (
    "gemini-flash-lite-latest",
    "gemini-flash-latest",
    "gemma-4-31b-it",
    "gemma-3-27b-it",
)


def _model_version_nums(model_name: str) -> list[int]:
    return [int(n) for n in re.findall(r"\d+", model_name.lower())]


def discover_gemini_models(
    client: Any,
    preferred_cached: str = "",
    max_candidates: int = GEMINI_MAX_CANDIDATES,
    prefer_strong_models: bool = False,
    cache_key: str = "default",
) -> list[str]:
    """List available Gemini models and return fast/free-tier candidates in priority order."""
    now = time.time()
    cached_entry = _DISCOVERY_CACHE.get(cache_key)
    if cached_entry and cached_entry[0] > now:
        available = set(cached_entry[1])
    else:
        available = set()
        try:
            for model in client.models.list():
                name = str(getattr(model, "name", "") or "").replace("models/", "").strip()
                if not name:
                    continue
                actions = getattr(model, "supported_actions", None)
                if actions and not any("generatecontent" in str(a).lower() for a in actions):
                    continue
                available.add(name)
            _DISCOVERY_CACHE[cache_key] = (now + DISCOVERY_CACHE_TTL_S, set(available))
            LOG.info("GEMINI MODEL DISCOVERY: %s models exposed by API", len(available))
        except Exception as exc:
            LOG.warning("GEMINI MODEL DISCOVERY failed; using fallback aliases: %s", exc)
            fallbacks = (
                ("gemini-flash-latest", "gemini-flash-lite-latest", "gemma-4-31b-it", "gemma-3-27b-it")
                if prefer_strong_models
                else FALLBACK_MODELS
            )
            return [m for m in (preferred_cached, *fallbacks) if m and m not in _DEAD_MODELS][:max_candidates]

    priority = [p.strip().lower() for p in os.environ.get("GEMINI_MODEL_PRIORITY", "hydrogen,helium").split(",") if p.strip()]

    def _prio(n: str) -> int:
        low = n.lower()
        for i, p in enumerate(priority):
            if p in low:
                return i
        return len(priority)

    lite_models: list[str] = []
    standard_flash: list[str] = []
    for name in available:
        lower = name.lower()
        if lower.startswith("gemma-") or not lower.startswith("gemini-"):
            continue
        if any(marker in lower for marker in EXCLUDED_MODEL_MARKERS):
            continue
        if "lite" in lower:
            lite_models.append(name)
        else:
            standard_flash.append(name)

    lite_models.sort(key=_model_version_nums, reverse=True)
    standard_flash.sort(key=lambda n: (_prio(n), [-x for x in _model_version_nums(n)]))

    ordered: list[str] = []
    if preferred_cached and preferred_cached in available:
        ordered.append(preferred_cached)

    gemma_models = sorted(
        (n for n in available if (n.lower().startswith("gemma-") and n.lower().endswith("-it"))),
        key=_model_version_nums,
        reverse=True,
    )
    if prefer_strong_models:
        primary_pool = standard_flash[:4] + lite_models[:2] + gemma_models[:2]
    else:
        # Keep stronger models off the front of the queue; Lite/Gemma have far higher free quota.
        primary_pool = lite_models[:2] + gemma_models[:2] + standard_flash[:4]
    for name in primary_pool:
        if name not in ordered:
            ordered.append(name)

    ordered = [m for m in ordered if m not in _DEAD_MODELS][:max_candidates]
    LOG.info("GEMINI MODEL DISCOVERY: candidates in order: %s", ", ".join(ordered) or "none")
    return ordered


def build_gemini_config(
    types: Any,
    model_name: str,
    response_schema: Any = None,
    thinking_level: str = "low",
    max_output_tokens: int | None = None,
    enable_light_thinking: bool = False,
) -> Any:
    """Build GenerateContentConfig tailored to the selected model's capabilities."""
    lower = model_name.lower()
    if lower.startswith("gemma-"):
        return types.GenerateContentConfig()

    if re.search(r"gemini-2\.5", lower):
        thinking_cfg = types.ThinkingConfig(thinking_budget=512 if enable_light_thinking else 0)
    else:
        thinking_cfg = types.ThinkingConfig(thinking_level=thinking_level)

    kwargs: dict[str, Any] = {
        "response_mime_type": "application/json",
        "thinking_config": thinking_cfg,
    }
    if response_schema is not None:
        kwargs["response_schema"] = response_schema
    if max_output_tokens is not None:
        kwargs["max_output_tokens"] = max_output_tokens
    return types.GenerateContentConfig(**kwargs)


def parse_json_response(text: str | None) -> Any:
    """Extract and parse JSON from a model response (handles markdown fences from Gemma)."""
    raw = (text or "").strip()
    if not raw:
        raise ValueError("Empty response from Gemini")

    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", raw, re.IGNORECASE)
    if fenced:
        raw = fenced.group(1).strip()

    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        start_obj = raw.find("{")
        start_arr = raw.find("[")
        starts = [i for i in (start_obj, start_arr) if i != -1]
        if not starts:
            raise
        start = min(starts)
        end = max(raw.rfind("}"), raw.rfind("]"))
        if end <= start:
            raise
        return json.loads(raw[start : end + 1])


def _get_cached_client(api_key: str, timeout_ms: int) -> tuple[Any, Any]:
    from google import genai
    from google.genai import types

    cache_key = (api_key, timeout_ms)
    client = _CLIENT_CACHE.get(cache_key)
    if client is None:
        client = genai.Client(
            api_key=api_key,
            http_options=types.HttpOptions(timeout=timeout_ms),
        )
        _CLIENT_CACHE[cache_key] = client
    return client, types


def generate_json_with_fallback(
    prompt: str | list[Any],
    *,
    api_key: str | None = None,
    preferred_cached: str = "",
    response_schema: Any = None,
    timeout_ms: int = 18_000,
    require_audio: bool = False,
    thinking_level: str = "low",
    max_output_tokens: int | None = None,
    prefer_strong_models: bool = False,
    max_wait_s: float | None = None,
) -> tuple[Any, str]:
    """Call Gemini with automatic model discovery & fallback, returning (parsed_json, model_name).

    `prompt` may be a string or a list of multimodal parts (e.g. [text, Part.from_bytes(...)]).
    Persist the returned `model_name` in your app's state/DB and pass it back as
    `preferred_cached` on subsequent calls to hit the working model first.
    """
    key = api_key or os.environ.get("GEMINI_API_KEY", "").strip()
    if not key:
        raise RuntimeError("GEMINI_API_KEY is not set")

    client, types = _get_cached_client(key, timeout_ms)

    def _try_model(model_name: str, attempt_timeout_ms: int | None = None) -> tuple[Any, str]:
        gen_config = build_gemini_config(
            types,
            model_name,
            response_schema=response_schema,
            thinking_level=thinking_level,
            max_output_tokens=max_output_tokens,
            enable_light_thinking=prefer_strong_models,
        )
        effective_timeout_ms = (
            max(MIN_GEMINI_DEADLINE_MS, attempt_timeout_ms)
            if attempt_timeout_ms is not None
            else None
        )
        if effective_timeout_ms is not None:
            gen_config.http_options = types.HttpOptions(timeout=effective_timeout_ms)
        try:
            response = client.models.generate_content(
                model=model_name,
                contents=prompt,
                config=gen_config,
            )
        except Exception as cfg_exc:
            err_lower = str(cfg_exc).lower()
            if "thinking" in err_lower and any(
                k in err_lower for k in ("invalid", "unsupported", "unknown")
            ):
                fallback_kwargs: dict[str, Any] = {"response_mime_type": "application/json"}
                if response_schema is not None and not model_name.lower().startswith("gemma-"):
                    fallback_kwargs["response_schema"] = response_schema
                if max_output_tokens is not None:
                    fallback_kwargs["max_output_tokens"] = max_output_tokens
                if effective_timeout_ms is not None:
                    fallback_kwargs["http_options"] = types.HttpOptions(timeout=effective_timeout_ms)
                response = client.models.generate_content(
                    model=model_name,
                    contents=prompt,
                    config=types.GenerateContentConfig(**fallback_kwargs),
                )
            else:
                raise
        parsed = parse_json_response(response.text)
        LOG.info("GEMINI SUCCESS: answered by %s", model_name)
        return parsed, model_name

    errors: list[str] = []

    if max_wait_s is None:
        default_wait = float(os.environ.get("GEMINI_MAX_WAIT_S", "28") or 28)
        max_wait_s = default_wait + (8 if require_audio else 0)
    deadline = time.time() + max_wait_s

    def _remaining_ms() -> int:
        return int((deadline - time.time()) * 1000)

    use_cached = bool(
        preferred_cached
        and not prefer_strong_models
        and not _cooling(preferred_cached)
        and (not require_audio or not preferred_cached.lower().startswith("gemma-"))
    )
    if use_cached and _remaining_ms() >= MIN_GEMINI_DEADLINE_MS:
        try:
            return _try_model(
                preferred_cached,
                max(MIN_GEMINI_DEADLINE_MS, min(timeout_ms, _remaining_ms())),
            )
        except Exception as exc:
            message = str(exc)
            code = str(getattr(exc, "code", None) or getattr(exc, "status_code", None) or "")
            upper_msg = message.upper()
            errors.append(f"{preferred_cached}: {message[:250]}")
            LOG.warning("GEMINI CACHED MODEL FAILED (%s): %s", preferred_cached, message[:350])
            if _is_rate_limit(exc):
                _mark_cooldown(preferred_cached, exc)
            if code in {"401", "403"} or "API_KEY_INVALID" in upper_msg or "PERMISSION_DENIED" in upper_msg:
                raise RuntimeError(f"Gemini authentication error ({preferred_cached}): {message}") from exc

    discovery_key = key[-8:] if len(key) >= 8 else key
    model_names = [
        m
        for m in discover_gemini_models(
            client,
            preferred_cached="",
            prefer_strong_models=prefer_strong_models,
            cache_key=discovery_key,
        )
        if (
            m not in _DEAD_MODELS
            and not (use_cached and m == preferred_cached)
            and (not require_audio or not m.lower().startswith("gemma-"))
        )
    ]
    if not model_names:
        raise RuntimeError("No usable Gemini models discovered: " + " | ".join(errors))

    budget_out = False
    for idx, model_name in enumerate(model_names):
        if _cooling(model_name):
            continue
        rem = _remaining_ms()
        if rem < MIN_GEMINI_DEADLINE_MS:
            errors.append("overall time budget exhausted")
            budget_out = True
            break

        has_fallback = any(
            not m.lower().startswith("gemma-") and not _cooling(m)
            for m in model_names[idx + 1 :]
        )
        if has_fallback and rem >= MIN_GEMINI_DEADLINE_MS * 2:
            attempt_ms = min(15_000, rem - MIN_GEMINI_DEADLINE_MS)
        else:
            attempt_ms = rem
        attempt_ms = max(MIN_GEMINI_DEADLINE_MS, min(attempt_ms, timeout_ms))

        try:
            return _try_model(model_name, attempt_ms)
        except Exception as exc:
            message = str(exc)
            code = str(getattr(exc, "code", None) or getattr(exc, "status_code", None) or "")
            upper_msg = message.upper()
            errors.append(f"{model_name}: {message[:250]}")
            LOG.warning("GEMINI MODEL FAILED: %s: %s", model_name, message[:350])
            if _is_rate_limit(exc):
                _mark_cooldown(model_name, exc)
            if code in {"401", "403"} or "API_KEY_INVALID" in upper_msg or "PERMISSION_DENIED" in upper_msg:
                raise RuntimeError(f"Gemini authentication error ({model_name}): {message}") from exc

    def _speed_rank(m: str) -> int:
        low = m.lower()
        return 0 if "lite" in low else 1 if not low.startswith("gemma-") else 2

    last_resort_pool = [
        m for m in sorted(model_names, key=_speed_rank)
        if m not in _DEAD_MODELS and not m.lower().startswith("gemma-")
    ][:2]
    if not last_resort_pool:
        last_resort_pool = [m for m in sorted(model_names, key=_speed_rank) if m not in _DEAD_MODELS][:2]

    if last_resort_pool and not budget_out:
        time.sleep(1.5)
    for model_name in last_resort_pool:
        try:
            LOG.warning("GEMINI LAST RESORT: trying %s", model_name)
            return _try_model(model_name, 12_000)
        except Exception as exc:
            errors.append(f"{model_name} (last resort): {str(exc)[:200]}")
            if _is_rate_limit(exc):
                _mark_cooldown(model_name, exc)

    raise RuntimeError("All Gemini model attempts failed: " + " | ".join(errors))
