"""Reusable Gemini API helper with automatic free-tier model discovery,
working-model caching, thinking-config fallback, and JSON response parsing.

Extracted from ArtistsNetworkCalendar/scraper.py (and academic_jobs_bot.py).
Requires: google-genai>=1.0.0
"""

from __future__ import annotations

import json
import logging
import os
import re
from typing import Any

LOG = logging.getLogger(__name__)

GEMINI_MAX_CANDIDATES = 5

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
) -> list[str]:
    """List available Gemini models and return fast/free-tier candidates in priority order."""
    available: set[str] = set()
    try:
        for model in client.models.list():
            name = str(getattr(model, "name", "") or "").replace("models/", "").strip()
            if not name:
                continue
            actions = getattr(model, "supported_actions", None)
            if actions and not any("generatecontent" in str(a).lower() for a in actions):
                continue
            available.add(name)
        LOG.info("GEMINI MODEL DISCOVERY: %s models exposed by API", len(available))
    except Exception as exc:
        LOG.warning("GEMINI MODEL DISCOVERY failed; using fallback aliases: %s", exc)
        return [m for m in (preferred_cached, *FALLBACK_MODELS) if m][:max_candidates]

    lite_models: list[str] = []
    standard_flash: list[str] = []
    for name in available:
        lower = name.lower()
        if not lower.startswith("gemini-"):
            continue
        if re.match(r"^gemini-4\b", lower):
            continue
        if any(marker in lower for marker in EXCLUDED_MODEL_MARKERS):
            continue
        if "lite" in lower:
            lite_models.append(name)
        elif "flash" in lower:
            standard_flash.append(name)

    lite_models.sort(key=_model_version_nums, reverse=True)
    standard_flash.sort(key=_model_version_nums, reverse=True)

    ordered: list[str] = []
    if preferred_cached and preferred_cached in available:
        ordered.append(preferred_cached)

    for name in lite_models[:2] + standard_flash[:2]:
        if name not in ordered:
            ordered.append(name)

    for gemma_name in ("gemma-4-31b-it", "gemma-3-27b-it"):
        if gemma_name in available and gemma_name not in ordered:
            ordered.append(gemma_name)

    ordered = ordered[:max_candidates]
    LOG.info("GEMINI MODEL DISCOVERY: candidates in order: %s", ", ".join(ordered) or "none")
    return ordered


def build_gemini_config(types: Any, model_name: str, response_schema: Any = None) -> Any:
    """Build GenerateContentConfig tailored to the selected model's capabilities."""
    lower = model_name.lower()
    if lower.startswith("gemma-"):
        return types.GenerateContentConfig()

    if re.search(r"gemini-2\.5", lower):
        thinking_cfg = types.ThinkingConfig(thinking_budget=0)
    else:
        thinking_cfg = types.ThinkingConfig(thinking_level="low")

    kwargs: dict[str, Any] = {
        "response_mime_type": "application/json",
        "thinking_config": thinking_cfg,
    }
    if response_schema is not None:
        kwargs["response_schema"] = response_schema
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


def generate_json_with_fallback(
    prompt: str | list[Any],
    *,
    api_key: str | None = None,
    preferred_cached: str = "",
    response_schema: Any = None,
    timeout_ms: int = 30_000,
    require_audio: bool = False,
) -> tuple[Any, str]:
    """Call Gemini with automatic model discovery & fallback, returning (parsed_json, model_name).

    `prompt` may be a string or a list of multimodal parts (e.g. [text, Part.from_bytes(...)]).
    Persist the returned `model_name` in your app's state/DB and pass it back as
    `preferred_cached` on subsequent calls to hit the working model first.
    """
    from google import genai
    from google.genai import types

    key = api_key or os.environ.get("GEMINI_API_KEY", "").strip()
    if not key:
        raise RuntimeError("GEMINI_API_KEY is not set")

    client = genai.Client(
        api_key=key,
        http_options=types.HttpOptions(timeout=timeout_ms),
    )

    def _try_model(model_name: str) -> tuple[Any, str]:
        gen_config = build_gemini_config(types, model_name, response_schema=response_schema)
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

    # Fast path: try the cached working model directly without calling models.list()
    if preferred_cached and (not require_audio or not preferred_cached.lower().startswith("gemma-")):
        try:
            return _try_model(preferred_cached)
        except Exception as exc:
            message = str(exc)
            code = str(getattr(exc, "code", None) or getattr(exc, "status_code", None) or "")
            upper_msg = message.upper()
            errors.append(f"{preferred_cached}: {message[:250]}")
            LOG.warning("GEMINI CACHED MODEL FAILED (%s): %s", preferred_cached, message[:350])
            if code in {"401", "403"} or "API_KEY_INVALID" in upper_msg or "PERMISSION_DENIED" in upper_msg:
                raise RuntimeError(f"Gemini authentication error ({preferred_cached}): {message}") from exc

    model_names = [
        m for m in discover_gemini_models(client, preferred_cached="")
        if m != preferred_cached and (not require_audio or not m.lower().startswith("gemma-"))
    ]
    if not model_names:
        raise RuntimeError("No usable Gemini models discovered: " + " | ".join(errors))

    for model_name in model_names:
        try:
            return _try_model(model_name)
        except Exception as exc:
            message = str(exc)
            code = str(getattr(exc, "code", None) or getattr(exc, "status_code", None) or "")
            upper_msg = message.upper()
            errors.append(f"{model_name}: {message[:250]}")
            LOG.warning("GEMINI MODEL FAILED: %s: %s", model_name, message[:350])

            if code in {"401", "403"} or "API_KEY_INVALID" in upper_msg or "PERMISSION_DENIED" in upper_msg:
                raise RuntimeError(f"Gemini authentication error ({model_name}): {message}") from exc

    raise RuntimeError("All Gemini model attempts failed: " + " | ".join(errors))
