from __future__ import annotations

import base64
from datetime import date, timedelta
import json
import logging
from typing import Any

from sqlalchemy import func
from sqlalchemy.orm import Session

from app.categories import infer_food_category, normalize_category
from app.config import settings
from app.gemini_helper import generate_json_with_fallback
from app.models import AppState, Food, FoodLog, GoalSettings, MealTemplate, WaterLog, WeightLog
from app.schemas import (
    CoachAction,
    CoachChatResponse,
    FoodCreate,
    ParsedFoodItem,
    ParsedMealIngredient,
    ParseFoodResponse,
    ParseLibraryResponse,
)

LOG = logging.getLogger(__name__)
MODEL_CACHE_KEY = "gemini_working_model"
VALID_MEAL_TYPES = {"breakfast", "lunch", "dinner", "snack"}


def _get_cached_model(db: Session) -> str:
    row = db.get(AppState, MODEL_CACHE_KEY)
    return row.value.strip() if row and row.value else ""


def _set_cached_model(db: Session, model_name: str) -> None:
    if not model_name:
        return
    row = db.get(AppState, MODEL_CACHE_KEY)
    if row is None:
        db.add(AppState(key=MODEL_CACHE_KEY, value=model_name))
    else:
        row.value = model_name
    db.commit()


def _safe_float(val: Any, default: float = 0.0) -> float:
    try:
        num = float(val)
        return max(0.0, num)
    except (TypeError, ValueError):
        return default


def _build_library_context(db: Session) -> tuple[str, dict[int, Food]]:
    foods = (
        db.query(Food)
        .order_by(Food.is_favorite.desc(), Food.use_count.desc(), Food.name.asc())
        .limit(250)
        .all()
    )
    food_map = {f.id: f for f in foods}
    lib_lines = []
    for f in foods:
        alias_part = f" | {f.aliases}" if f.aliases else ""
        brand_part = f" ({f.brand})" if f.brand else ""
        lib_lines.append(f"{f.id}: {f.name}{brand_part} [{f.default_serving_g:g}g]{alias_part}")

    templates = db.query(MealTemplate).order_by(MealTemplate.name.asc()).limit(50).all()
    tpl_lines = []
    for t in templates:
        parts = [f"{it.food_id}:{it.food.name} {it.grams:g}g" for it in t.items if it.food]
        if parts:
            tpl_lines.append(f"'{t.name}': " + ", ".join(parts))

    context = "LIBRARY (id: name [default_g] | aliases):\n" + ("\n".join(lib_lines) if lib_lines else "(empty)")
    if tpl_lines:
        context += "\n\nMEAL TEMPLATES (expand to food_id items if mentioned):\n" + "\n".join(tpl_lines)
    return context, food_map


def parse_food_input(
    db: Session,
    text: str,
    default_meal_type: str = "snack",
    *,
    audio_bytes: bytes | None = None,
    audio_mime_type: str = "audio/webm",
    image_bytes: bytes | None = None,
    image_mime_type: str = "image/jpeg",
) -> ParseFoodResponse:
    api_key = settings.GEMINI_API_KEY
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is not configured. Add it to your .env file.")

    library_context, food_map = _build_library_context(db)
    clean_text = (text or "").strip()
    if audio_bytes:
        user_input_block = "USER INPUT: Listen carefully to the attached voice recording (may be German, Austrian German, English, or mixed) and parse everything they ate, drank, or weighed."
    elif image_bytes:
        note_part = f"\nUSER NOTE: {clean_text}" if clean_text else ""
        user_input_block = (
            "USER INPUT: Analyze the attached meal/food photo carefully. Identify every distinct food/drink item visible "
            "and estimate realistic European portion weights in grams (accounting for any user note like 'only ate half' or 'without sauce')."
            + note_part
        )
    else:
        user_input_block = f"USER INPUT:\n{clean_text}"
    prompt = f"""Parse the user's food, plain water, and body weight input (English, German, Austrian German, or mixed) into compact JSON.

RULES:
1. Metric units ONLY (g, ml, kcal, sodium mg). European labels list fiber separately from carbs.
2. ALWAYS check LIBRARY first. If matched, set `food_id` to its integer ID and OMIT all `*_per_100g` fields (server looks them up).
   If a MEAL TEMPLATE is mentioned, expand it into its `food_id` items with any user modifications (e.g. "without honey", "150ml milk instead of 240", "double oats", swaps) and set `notes` on every expanded item to `"Meal: <exact template name>"`.
3. If grams are omitted (e.g. "2 eggs", "a banana", "1 scoop whey"), use the library's `[default_g]` or realistic European weights in grams.
4. Only when `food_id` is `null` (not in library), include realistic European per-100g estimates (`kcal_per_100g`, `protein_per_100g`, `carbs_per_100g`, `fat_per_100g`, `fiber_per_100g`, `sugar_per_100g`, `sodium_mg_per_100g`).
5. Detect `meal_type` if stated ("breakfast"/"Frühstück"->"breakfast", "lunch"/"Mittagessen"->"lunch", "dinner"/"Abendessen"->"dinner", else "{default_meal_type}").
6. Put plain water total ml in `water_ml` (not in `items`). Put body weight in kg in `weight_kg` (else `null`, not in `items`).

{library_context}

{user_input_block}

Return ONLY valid JSON:
{{
  "transcript": "clean transcript if audio was provided, else empty string",
  "items": [
    {{
      "food_id": 123,
      "food_name": "Name",
      "grams": 250,
      "meal_type": "{default_meal_type}",
      "notes": ""
    }}
  ],
  "water_ml": 0,
  "weight_kg": null
}}"""

    contents: str | list[Any] = prompt
    if audio_bytes or image_bytes:
        from google.genai import types
        parts: list[Any] = [prompt]
        if image_bytes:
            clean_img_mime = (image_mime_type or "image/jpeg").split(";")[0].strip()
            parts.insert(0, types.Part.from_bytes(data=image_bytes, mime_type=clean_img_mime))
        if audio_bytes:
            clean_audio_mime = (audio_mime_type or "audio/webm").split(";")[0].strip()
            parts.append(types.Part.from_bytes(data=audio_bytes, mime_type=clean_audio_mime))
        contents = parts

    cached = _get_cached_model(db)
    data, model_used = generate_json_with_fallback(
        contents,
        api_key=api_key,
        preferred_cached=cached,
        require_audio=bool(audio_bytes or image_bytes),
        timeout_ms=20_000 if image_bytes else 18_000,
        thinking_level="minimal",
    )
    _set_cached_model(db, model_used)

    if not isinstance(data, dict):
        raise RuntimeError(f"Unexpected Gemini response format: {type(data).__name__}")

    raw_items = data.get("items") or []
    parsed_items: list[ParsedFoodItem] = []

    for raw in raw_items:
        if not isinstance(raw, dict):
            continue
        grams = _safe_float(raw.get("grams"), 100.0)
        if grams <= 0:
            grams = 100.0

        meal_type = str(raw.get("meal_type") or default_meal_type).lower().strip()
        if meal_type not in VALID_MEAL_TYPES:
            meal_type = default_meal_type

        raw_fid = raw.get("food_id")
        matched_food: Food | None = None
        if raw_fid is not None:
            try:
                matched_food = food_map.get(int(raw_fid))
            except (TypeError, ValueError):
                matched_food = None

        factor = grams / 100.0
        if matched_food is not None:
            # Always compute exact macros from the user's saved library record!
            k100 = matched_food.kcal_per_100g
            p100 = matched_food.protein_per_100g
            c100 = matched_food.carbs_per_100g
            f100 = matched_food.fat_per_100g
            fi100 = matched_food.fiber_per_100g
            su100 = matched_food.sugar_per_100g
            so100 = matched_food.sodium_mg_per_100g
            display_name = matched_food.name
            source = "ai_matched"
            matched_lib_name = matched_food.name
        else:
            k100 = _safe_float(raw.get("kcal_per_100g"))
            p100 = _safe_float(raw.get("protein_per_100g"))
            c100 = _safe_float(raw.get("carbs_per_100g"))
            f100 = _safe_float(raw.get("fat_per_100g"))
            fi100 = _safe_float(raw.get("fiber_per_100g"))
            su100 = _safe_float(raw.get("sugar_per_100g"))
            so100 = _safe_float(raw.get("sodium_mg_per_100g"))
            display_name = str(raw.get("food_name") or "Unknown food").strip() or "Unknown food"
            source = "ai_estimate"
            matched_lib_name = None

        parsed_items.append(
            ParsedFoodItem(
                food_id=matched_food.id if matched_food else None,
                food_name=display_name,
                grams=round(grams, 1),
                meal_type=meal_type,  # type: ignore[arg-type]
                kcal=round(k100 * factor, 1),
                protein_g=round(p100 * factor, 1),
                carbs_g=round(c100 * factor, 1),
                fat_g=round(f100 * factor, 1),
                fiber_g=round(fi100 * factor, 1),
                sugar_g=round(su100 * factor, 1),
                sodium_mg=round(so100 * factor, 1),
                kcal_per_100g=round(k100, 1),
                protein_per_100g=round(p100, 1),
                carbs_per_100g=round(c100, 1),
                fat_per_100g=round(f100, 1),
                fiber_per_100g=round(fi100, 1),
                sugar_per_100g=round(su100, 1),
                sodium_mg_per_100g=round(so100, 1),
                source=source,  # type: ignore[arg-type]
                matched_library_name=matched_lib_name,
                confidence=str(raw.get("confidence") or ("high" if matched_food else "medium")),
                notes=str(raw.get("notes") or "")[:300],
            )
        )

    water_ml = int(_safe_float(data.get("water_ml"), 0))
    weight_kg: float | None = None
    raw_weight = data.get("weight_kg")
    if raw_weight is not None:
        w = _safe_float(raw_weight, 0.0)
        if 20.0 < w < 350.0:
            weight_kg = round(w, 2)
    reply = str(data.get("reply") or "").strip()
    transcript = str(data.get("transcript") or "").strip()
    return ParseFoodResponse(
        items=parsed_items,
        water_ml=water_ml,
        weight_kg=weight_kg,
        transcript=transcript,
        reply=reply,
        model_used=model_used,
    )


def _build_spelling_glossary(db: Session) -> str:
    """Compact deduplicated list of distinctive food/meal words for accurate transcription spelling."""
    import re

    foods = db.query(Food.name).order_by(Food.use_count.desc(), Food.name.asc()).limit(100).all()
    meals = db.query(MealTemplate.name).order_by(MealTemplate.name.asc()).limit(30).all()
    stop = {
        "raw", "roh", "frische", "zart", "aus", "der", "dose", "mit", "und", "ohne",
        "soft", "regular", "natur", "leichte", "gerieben", "gehackte", "frozen",
        "ungekocht", "mix", "bar", "größe", "fresh", "generic",
    }
    terms: list[str] = []
    seen: set[str] = set()
    for (mname,) in meals:
        clean = (mname or "").strip()
        if clean and clean.lower() not in seen:
            seen.add(clean.lower())
            terms.append(clean)
    for (fname,) in foods:
        for tok in re.split(r"[\s,/()+]+", fname or ""):
            t = tok.strip()
            low = t.lower()
            if len(t) >= 4 and low not in seen and low not in stop and not re.fullmatch(r"[\d.,%+-]+", t):
                seen.add(low)
                terms.append(t)
    return ", ".join(terms[:55])


def transcribe_audio_input(
    db: Session,
    audio_bytes: bytes,
    audio_mime_type: str = "audio/webm",
) -> tuple[str, str]:
    """Transcribe a voice note quickly using Gemini with minimal thinking and compact spelling hints."""
    api_key = settings.GEMINI_API_KEY
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is not configured. Add it to your .env file.")

    glossary = _build_spelling_glossary(db)
    glossary_line = (
        f"For spelling of Austrian/German food or brand names ONLY when actually heard, reference: {glossary}.\n"
        if glossary
        else ""
    )
    prompt = (
        "Listen to the attached audio. First determine whether a human voice is actually speaking (`has_speech`: true or false). "
        'If `has_speech` is false (silence or only background noise), you MUST return `{"has_speech": false, "text": ""}` and NEVER invent or copy words.\n'
        "If `has_speech` is true, transcribe ONLY the spoken words accurately in their original language "
        "(German, Austrian German, English, or mixed), using digits for numbers and units (e.g. \"250g\", \"150ml\", \"64.5kg\").\n"
        f"{glossary_line}"
        'Return ONLY valid JSON: {"has_speech": true, "text": ""}'
    )

    from google.genai import types
    clean_mime = (audio_mime_type or "audio/webm").split(";")[0].strip()
    contents = [types.Part.from_bytes(data=audio_bytes, mime_type=clean_mime), prompt]

    cached = _get_cached_model(db)
    data, model_used = generate_json_with_fallback(
        contents,
        api_key=api_key,
        preferred_cached=cached,
        require_audio=True,
        timeout_ms=12_000,
        thinking_level="minimal",
        max_output_tokens=200,
    )
    _set_cached_model(db, model_used)

    if isinstance(data, dict) and data.get("has_speech") is False:
        return "", model_used
    transcript = str(data.get("text") if isinstance(data, dict) else "").strip()
    return transcript, model_used


def autofill_food_nutrition(db: Session, query: str) -> FoodCreate:
    api_key = settings.GEMINI_API_KEY
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is not configured. Add it to your .env file.")

    prompt = f"""Estimate accurate European/German nutrition label values per 100 g for this food:
"{query}"

Note: European labels list fiber separately from carbohydrates (carbs = available carbs). Sodium must be in mg per 100 g (1 g salt = 400 mg sodium).

Return ONLY valid JSON:
{{
  "name": "Clean food name",
  "brand": "Brand if mentioned, else empty string",
  "aliases": "comma-separated common German/English aliases",
  "category": "one of: protein, grains, produce, dairy, pantry, meals, other",
  "default_serving_g": 100,
  "default_serving_label": "e.g. 100 g or 1 Stück (120 g)",
  "kcal_per_100g": 0,
  "protein_per_100g": 0,
  "carbs_per_100g": 0,
  "fat_per_100g": 0,
  "fiber_per_100g": 0,
  "sugar_per_100g": 0,
  "sodium_mg_per_100g": 0
}}"""

    cached = _get_cached_model(db)
    data, model_used = generate_json_with_fallback(
        prompt,
        api_key=api_key,
        preferred_cached=cached,
    )
    _set_cached_model(db, model_used)

    if not isinstance(data, dict):
        raise RuntimeError("Unexpected Gemini autofill format")

    fname = str(data.get("name") or query).strip()[:160]
    fbrand = str(data.get("brand") or "").strip()[:120]
    faliases = str(data.get("aliases") or "").strip()[:250]
    fkcal = round(_safe_float(data.get("kcal_per_100g")), 1)
    fprot = round(_safe_float(data.get("protein_per_100g")), 1)
    fcarbs = round(_safe_float(data.get("carbs_per_100g")), 1)
    ffat = round(_safe_float(data.get("fat_per_100g")), 1)
    fcat = normalize_category(data.get("category")) or infer_food_category(
        fname, fbrand, faliases, fkcal, fprot, fcarbs, ffat
    )
    return FoodCreate(
        name=fname,
        brand=fbrand,
        aliases=faliases,
        category=fcat,
        default_serving_g=max(1.0, _safe_float(data.get("default_serving_g"), 100.0)),
        default_serving_label=str(data.get("default_serving_label") or "100 g").strip()[:80],
        kcal_per_100g=fkcal,
        protein_per_100g=fprot,
        carbs_per_100g=fcarbs,
        fat_per_100g=ffat,
        fiber_per_100g=round(_safe_float(data.get("fiber_per_100g")), 1),
        sugar_per_100g=round(_safe_float(data.get("sugar_per_100g")), 1),
        sodium_mg_per_100g=round(_safe_float(data.get("sodium_mg_per_100g")), 1),
        is_favorite=False,
    )


def parse_library_input(
    db: Session,
    text: str,
    *,
    image_bytes: bytes | None = None,
    image_mime_type: str = "image/jpeg",
) -> ParseLibraryResponse:
    api_key = settings.GEMINI_API_KEY
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is not configured. Add it to your .env file.")

    library_context, food_map = _build_library_context(db)
    clean_text = (text or "").strip()
    if image_bytes:
        note_part = f"\nUSER NOTE: {clean_text}" if clean_text else ""
        user_input_block = (
            "USER INPUT: Read the attached photo (e.g. a European/German nutrition facts table or product packaging). "
            "Extract the exact product name, brand (if visible), serving size, and exact per-100g nutrition values (kcal, protein, carbs, fat, fiber, sugar, sodium in mg — convert 1g salt = 400mg sodium)."
            + note_part
        )
    else:
        user_input_block = f"USER INPUT:\n{clean_text}"

    prompt = f"""You are a European/German nutrition database assistant.
The user wants to add EITHER:
- a single NEW FOOD item to their personal food library (kind = "food"), OR
- a NEW MEAL template combining multiple ingredients from their library (kind = "meal").

Decide which one the user intends and return ONLY valid JSON.

RULES FOR kind = "food":
- Always use the EXACT numbers from the user or the nutrition label photo (e.g. if they say "360 kcal and 8g protein", use 360 and 8!).
- If values are per piece/bar/serving (e.g. "1 bar is 45g and has 180 kcal and 5g protein"), convert accurately to per 100 g (`value / serving_g * 100`) and set `default_serving_g` to 45.
- If per-piece weight is not mentioned, assume the given macros are per 100 g and set `default_serving_g` to 100 (or a typical European piece weight if clearly a single item like a bar/roll).
- For any secondary macros not mentioned or not visible on the label (carbs, fat, fiber, sugar, sodium), set them to 0 unless explicitly asked to estimate them.
- Add helpful lowercase German/English `aliases` for voice matching.

RULES FOR kind = "meal":
- Match every ingredient against PERSONAL FOOD LIBRARY first using its exact `food_id` and `grams`.
- If an ingredient is NOT in PERSONAL FOOD LIBRARY, set `food_id` to `null`, set `food_name` to a clean name, set `grams`, AND estimate realistic European per-100 g values (`kcal_per_100g`, `protein_per_100g`, `carbs_per_100g`, `fat_per_100g`, `fiber_per_100g`, `sugar_per_100g`, `sodium_mg_per_100g`) so it can be auto-added to the library!

{library_context}

{user_input_block}

Return ONLY valid JSON:
{{
  "kind": "food" | "meal",
  "food": {{
    "name": "Clean food name",
    "brand": "",
    "aliases": "comma-separated aliases",
    "category": "one of: protein, grains, produce, dairy, pantry, meals, other",
    "default_serving_g": 100,
    "default_serving_label": "100 g",
    "kcal_per_100g": 0,
    "protein_per_100g": 0,
    "carbs_per_100g": 0,
    "fat_per_100g": 0,
    "fiber_per_100g": 0,
    "sugar_per_100g": 0,
    "sodium_mg_per_100g": 0
  }} or null,
  "meal_name": "Meal name" or null,
  "meal_items": [
    {{
      "food_id": 1 or null,
      "food_name": "Ingredient name",
      "grams": 250,
      "kcal_per_100g": 0,
      "protein_per_100g": 0,
      "carbs_per_100g": 0,
      "fat_per_100g": 0,
      "fiber_per_100g": 0,
      "sugar_per_100g": 0,
      "sodium_mg_per_100g": 0
    }}
  ],
  "reply": "Short 1-sentence summary"
}}"""

    contents: str | list[Any] = prompt
    if image_bytes:
        from google.genai import types
        clean_img_mime = (image_mime_type or "image/jpeg").split(";")[0].strip()
        contents = [types.Part.from_bytes(data=image_bytes, mime_type=clean_img_mime), prompt]

    cached = _get_cached_model(db)
    data, model_used = generate_json_with_fallback(
        contents,
        api_key=api_key,
        preferred_cached=cached,
        require_audio=bool(image_bytes),
        timeout_ms=20_000 if image_bytes else 18_000,
        thinking_level="minimal",
    )
    _set_cached_model(db, model_used)

    if not isinstance(data, dict):
        raise RuntimeError("Unexpected Gemini response format")

    kind = str(data.get("kind") or "food").lower().strip()
    if kind not in {"food", "meal"}:
        kind = "food"

    reply = str(data.get("reply") or "").strip()

    if kind == "meal":
        meal_items: list[ParsedMealIngredient] = []
        for raw in data.get("meal_items") or []:
            if not isinstance(raw, dict):
                continue
            food = None
            raw_fid = raw.get("food_id")
            if raw_fid is not None:
                try:
                    food = food_map.get(int(raw_fid))
                except (TypeError, ValueError):
                    food = None

            if food is not None:
                grams = max(1.0, _safe_float(raw.get("grams"), food.default_serving_g))
                fac = grams / 100.0
                meal_items.append(
                    ParsedMealIngredient(
                        food_id=food.id,
                        food_name=food.name,
                        grams=round(grams, 1),
                        kcal=round(food.kcal_per_100g * fac, 1),
                        protein_g=round(food.protein_per_100g * fac, 1),
                        is_new=False,
                        kcal_per_100g=food.kcal_per_100g,
                        protein_per_100g=food.protein_per_100g,
                        carbs_per_100g=food.carbs_per_100g,
                        fat_per_100g=food.fat_per_100g,
                        fiber_per_100g=food.fiber_per_100g,
                        sugar_per_100g=food.sugar_per_100g,
                        sodium_mg_per_100g=food.sodium_mg_per_100g,
                    )
                )
            else:
                fname = str(raw.get("food_name") or "").strip()
                if not fname:
                    continue
                grams = max(1.0, _safe_float(raw.get("grams"), 100.0))
                k100 = round(_safe_float(raw.get("kcal_per_100g")), 1)
                p100 = round(_safe_float(raw.get("protein_per_100g")), 1)
                c100 = round(_safe_float(raw.get("carbs_per_100g")), 1)
                f100 = round(_safe_float(raw.get("fat_per_100g")), 1)
                fi100 = round(_safe_float(raw.get("fiber_per_100g")), 1)
                su100 = round(_safe_float(raw.get("sugar_per_100g")), 1)
                so100 = round(_safe_float(raw.get("sodium_mg_per_100g")), 1)
                fac = grams / 100.0
                meal_items.append(
                    ParsedMealIngredient(
                        food_id=None,
                        food_name=fname[:160],
                        grams=round(grams, 1),
                        kcal=round(k100 * fac, 1),
                        protein_g=round(p100 * fac, 1),
                        is_new=True,
                        kcal_per_100g=k100,
                        protein_per_100g=p100,
                        carbs_per_100g=c100,
                        fat_per_100g=f100,
                        fiber_per_100g=fi100,
                        sugar_per_100g=su100,
                        sodium_mg_per_100g=so100,
                    )
                )
        return ParseLibraryResponse(
            kind="meal",
            meal_name=str(data.get("meal_name") or "New Meal").strip()[:160],
            meal_items=meal_items,
            unmatched_ingredients=[],
            reply=reply,
            model_used=model_used,
        )

    raw_food = data.get("food") or {}
    if not isinstance(raw_food, dict):
        raw_food = {}
    fname = str(raw_food.get("name") or "New Food").strip()[:160]
    fbrand = str(raw_food.get("brand") or "").strip()[:120]
    faliases = str(raw_food.get("aliases") or "").strip()[:250]
    fkcal = round(_safe_float(raw_food.get("kcal_per_100g")), 1)
    fprot = round(_safe_float(raw_food.get("protein_per_100g")), 1)
    fcarbs = round(_safe_float(raw_food.get("carbs_per_100g")), 1)
    ffat = round(_safe_float(raw_food.get("fat_per_100g")), 1)
    fcat = normalize_category(raw_food.get("category")) or infer_food_category(
        fname, fbrand, faliases, fkcal, fprot, fcarbs, ffat
    )
    food_obj = FoodCreate(
        name=fname,
        brand=fbrand,
        aliases=faliases,
        category=fcat,
        default_serving_g=max(1.0, _safe_float(raw_food.get("default_serving_g"), 100.0)),
        default_serving_label=str(raw_food.get("default_serving_label") or "100 g").strip()[:80],
        kcal_per_100g=fkcal,
        protein_per_100g=fprot,
        carbs_per_100g=fcarbs,
        fat_per_100g=ffat,
        fiber_per_100g=round(_safe_float(raw_food.get("fiber_per_100g")), 1),
        sugar_per_100g=round(_safe_float(raw_food.get("sugar_per_100g")), 1),
        sodium_mg_per_100g=round(_safe_float(raw_food.get("sodium_mg_per_100g")), 1),
        is_favorite=False,
    )
    return ParseLibraryResponse(
        kind="food",
        food=food_obj,
        reply=reply,
        model_used=model_used,
    )


VALID_COACH_ACTION_TYPES = {
    "create_food",
    "add_food",
    "rename_food",
    "update_food",
    "update_log_grams",
    "delete_log",
    "log_food",
    "update_goals",
}


def _build_coach_context(db: Session, active_date: str) -> str:
    goals = db.get(GoalSettings, 1)
    if goals:
        goals_block = (
            f"GOALS: {goals.kcal_target:g} kcal | P {goals.protein_g_target:g}g | "
            f"C {goals.carbs_g_target:g}g | F {goals.fat_g_target:g}g | "
            f"Fiber {goals.fiber_g_target:g}g | Sugar <={goals.sugar_g_target:g}g | "
            f"Sodium <={goals.sodium_mg_target:g}mg | Water {goals.water_ml_target}ml"
        )
    else:
        goals_block = "GOALS: (default)"

    # Active day logs, totals, water, weight
    day_logs = (
        db.query(FoodLog)
        .filter(FoodLog.log_date == active_date)
        .order_by(FoodLog.created_at.desc(), FoodLog.id.desc())
        .all()
    )
    tot = {
        "kcal": round(sum(x.kcal for x in day_logs), 1),
        "p": round(sum(x.protein_g for x in day_logs), 1),
        "c": round(sum(x.carbs_g for x in day_logs), 1),
        "f": round(sum(x.fat_g for x in day_logs), 1),
        "fib": round(sum(x.fiber_g for x in day_logs), 1),
        "sug": round(sum(x.sugar_g for x in day_logs), 1),
        "sod": round(sum(x.sodium_mg for x in day_logs), 0),
    }
    water_ml = int(
        db.query(func.coalesce(func.sum(WaterLog.amount_ml), 0))
        .filter(WaterLog.log_date == active_date)
        .scalar()
        or 0
    )
    w_row = db.query(WeightLog).filter(WeightLog.log_date == active_date).first()
    w_str = f"{w_row.weight_kg:.2f}kg" if w_row else "not logged"

    rem_str = ""
    if goals:
        rem_str = (
            f" | REMAINING: {round(goals.kcal_target - tot['kcal'])} kcal, "
            f"{round(goals.protein_g_target - tot['p'], 1)}g P, "
            f"{round(goals.carbs_g_target - tot['c'], 1)}g C, "
            f"{round(goals.fat_g_target - tot['f'], 1)}g F, "
            f"{round(goals.fiber_g_target - tot['fib'], 1)}g Fiber, "
            f"{max(0, goals.water_ml_target - water_ml)}ml Water"
        )

    day_lines = [
        f"ACTIVE DAY ({active_date}): {tot['kcal']:g} kcal | P {tot['p']:g}g | C {tot['c']:g}g | F {tot['f']:g}g | "
        f"Fiber {tot['fib']:g}g | Sugar {tot['sug']:g}g | Na {tot['sod']:g}mg | Water {water_ml}ml | Weight {w_str}{rem_str}"
    ]
    if day_logs:
        day_lines.append("TODAY'S LOGS (log_id | food_id | name | grams | kcal | P):")
        for x in day_logs[:40]:
            fid_str = str(x.food_id) if x.food_id else "null"
            note_part = f" [{x.notes}]" if x.notes else ""
            day_lines.append(
                f"  log_id={x.id} | food_id={fid_str} | {x.food_name} | {x.grams:g}g | {x.kcal:.0f}kcal | {x.protein_g:.1f}g P{note_part}"
            )
    else:
        day_lines.append("TODAY'S LOGS: (none yet)")

    # Last 30 days summary (exclude today so incomplete logs don't skew averages)
    today = date.today()
    try:
        end_d = date.fromisoformat(active_date)
    except ValueError:
        end_d = today
    if end_d >= today:
        end_d = today - timedelta(days=1)
    start_str = (end_d - timedelta(days=29)).isoformat()
    end_str = end_d.isoformat()

    day_aggs = (
        db.query(
            FoodLog.log_date,
            func.sum(FoodLog.kcal).label("kcal"),
            func.sum(FoodLog.protein_g).label("p"),
            func.sum(FoodLog.carbs_g).label("c"),
            func.sum(FoodLog.fat_g).label("f"),
            func.sum(FoodLog.fiber_g).label("fib"),
            func.sum(FoodLog.sugar_g).label("sug"),
            func.sum(FoodLog.sodium_mg).label("sod"),
        )
        .filter(FoodLog.log_date >= start_str, FoodLog.log_date <= end_str)
        .group_by(FoodLog.log_date)
        .all()
    )
    # Exclude partial/empty days (< 400 kcal) when computing averages if we have fuller days
    full_days = [r for r in day_aggs if (r.kcal or 0) >= 400] or list(day_aggs)
    if full_days:
        n = len(full_days)
        avg_k = sum(float(r.kcal or 0) for r in full_days) / n
        avg_p = sum(float(r.p or 0) for r in full_days) / n
        avg_c = sum(float(r.c or 0) for r in full_days) / n
        avg_f = sum(float(r.f or 0) for r in full_days) / n
        avg_fib = sum(float(r.fib or 0) for r in full_days) / n
        avg_sug = sum(float(r.sug or 0) for r in full_days) / n
        avg_sod = sum(float(r.sod or 0) for r in full_days) / n
        p_hit = sum(1 for r in full_days if goals and float(r.p or 0) >= goals.protein_g_target * 0.95)
        fib_hit = sum(1 for r in full_days if goals and float(r.fib or 0) >= goals.fiber_g_target * 0.9)
        sug_over = sum(1 for r in full_days if goals and float(r.sug or 0) > goals.sugar_g_target)
        month_block = (
            f"LAST 30 DAYS ({n} logged days, {start_str}..{end_str}): "
            f"avg {avg_k:.0f} kcal | P {avg_p:.1f}g (hit goal {p_hit}/{n}d) | "
            f"C {avg_c:.1f}g | F {avg_f:.1f}g | Fiber {avg_fib:.1f}g (hit {fib_hit}/{n}d) | "
            f"Sugar {avg_sug:.1f}g (over limit {sug_over}/{n}d) | Na {avg_sod:.0f}mg"
        )
    else:
        month_block = f"LAST 30 DAYS ({start_str}..{end_str}): no logged days yet."

    w_rows = (
        db.query(WeightLog)
        .filter(WeightLog.log_date >= start_str, WeightLog.log_date <= end_str)
        .order_by(WeightLog.log_date.asc())
        .all()
    )
    if len(w_rows) >= 2:
        delta = w_rows[-1].weight_kg - w_rows[0].weight_kg
        month_block += f"\nWEIGHT TREND (30d): {w_rows[0].weight_kg:.2f}kg ({w_rows[0].log_date}) -> {w_rows[-1].weight_kg:.2f}kg ({w_rows[-1].log_date}), delta {delta:+.2f}kg"
    elif len(w_rows) == 1:
        month_block += f"\nWEIGHT (30d): {w_rows[0].weight_kg:.2f}kg ({w_rows[0].log_date})"

    top_foods = (
        db.query(FoodLog.food_name, func.count(FoodLog.id).label("cnt"))
        .filter(FoodLog.log_date >= start_str, FoodLog.log_date <= end_str)
        .group_by(FoodLog.food_name)
        .order_by(func.count(FoodLog.id).desc())
        .limit(15)
        .all()
    )
    if top_foods:
        month_block += "\nMOST EATEN (30d): " + ", ".join(f"{r.food_name} ({r.cnt}x)" for r in top_foods)

    # Compact Food Library & Meals
    foods = (
        db.query(Food)
        .order_by(Food.is_favorite.desc(), Food.use_count.desc(), Food.name.asc())
        .limit(180)
        .all()
    )
    lib_lines = []
    for f in foods:
        b = f" ({f.brand})" if f.brand else ""
        lib_lines.append(
            f"  id={f.id}: {f.name}{b} [{f.kcal_per_100g:.0f}kcal, {f.protein_per_100g:g}g P, {f.fiber_per_100g:g}g Fib /100g; def {f.default_serving_g:g}g]"
        )

    templates = db.query(MealTemplate).order_by(MealTemplate.name.asc()).limit(40).all()
    meal_lines = []
    for t in templates:
        tk = sum((it.food.kcal_per_100g * it.grams / 100.0) for it in t.items if it.food)
        tp = sum((it.food.protein_per_100g * it.grams / 100.0) for it in t.items if it.food)
        meal_lines.append(f"  '{t.name}': {tk:.0f} kcal, {tp:.0f}g P")

    parts = [
        goals_block,
        "\n".join(day_lines),
        month_block,
        "FOOD LIBRARY:\n" + ("\n".join(lib_lines) if lib_lines else "  (empty)"),
    ]
    if meal_lines:
        parts.append("SAVED MEALS:\n" + "\n".join(meal_lines))
    return "\n\n".join(parts)


def coach_chat(
    db: Session,
    messages: list[dict[str, str]],
    active_date: str,
) -> CoachChatResponse:
    api_key = settings.GEMINI_API_KEY
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is not configured. Add it to your .env file.")

    context_block = _build_coach_context(db, active_date)
    history_lines = []
    for m in messages[-14:]:
        role = "USER" if m.get("role") == "user" else "ASSISTANT"
        history_lines.append(f"{role}: {str(m.get('content') or '').strip()}")
    convo_block = "\n".join(history_lines)

    prompt = f"""You are FoodTracker's personal, practical nutrition coach and assistant.
Answer in the SAME language as the user's latest message (German/Austrian German or English).
Keep answers concise, clear, scannable (short paragraphs or bullet points with concrete numbers), and encouraging.

GUIDELINES:
- When asked what to eat today, look at REMAINING kcal/protein/fiber/macros on ACTIVE DAY and suggest concrete, realistic ideas — prioritizing items from the user's FOOD LIBRARY and SAVED MEALS, plus simple balanced whole-food additions if helpful (e.g. veggies, berries, legumes, fiber).
- When asked for 30-day / balance feedback, analyze the LAST 30 DAYS averages, goal hit rates, sugar/sodium/fiber patterns, weight trend, and top foods, and give 2-4 specific, actionable takeaways.
- When the user asks to ADD, SAVE, EDIT, FIX, RENAME, DELETE, LOG something, or CHANGE GOALS, include one or more structured items in `actions` using the EXACT `food_id` or `log_id` from context (or `create_food` when adding a new food not yet in `FOOD LIBRARY`)!
  In `reply`, briefly state what you prepared and tell them they can tap Confirm below. NEVER claim an edit or new food is already saved before they confirm.
- For pure advice/questions where no database change was requested, return `"actions": []`.

SUPPORTED ACTIONS (use exact keys):
1. `create_food`: `{{"name": "<str>", "brand": "<opt str>", "aliases": "<opt str>", "category": "<opt: protein|grains|produce|dairy|pantry|meals|other>", "default_serving_g": <opt float, default 100>, "default_serving_label": "<opt str>", "kcal_per_100g": <float>, "protein_per_100g": <float>, "carbs_per_100g": <float>, "fat_per_100g": <float>, "fiber_per_100g": <opt float>, "sugar_per_100g": <opt float>, "sodium_mg_per_100g": <opt float>, "also_log_grams": <opt float if user also ate it today>, "meal_type": "<opt breakfast|lunch|dinner|snack>"}}`
2. `rename_food`: `{{"food_id": <int>, "new_name": "<str>", "new_brand": "<optional str>", "update_logs": true}}`
3. `update_food`: `{{"food_id": <int>, "name": "<opt>", "brand": "<opt>", "aliases": "<opt>", "category": "<opt>", "kcal_per_100g": <opt float>, "protein_per_100g": <opt float>, "carbs_per_100g": <opt float>, "fat_per_100g": <opt float>, "fiber_per_100g": <opt float>, "sugar_per_100g": <opt float>, "sodium_mg_per_100g": <opt float>, "default_serving_g": <opt float>, "default_serving_label": "<opt>", "update_logs": true}}`
4. `update_log_grams`: `{{"log_id": <int>, "grams": <float>}}`
5. `delete_log`: `{{"log_id": <int>}}`
6. `log_food`: `{{"food_id": <int>, "grams": <float>, "log_date": "{active_date}", "meal_type": "<opt breakfast|lunch|dinner|snack>"}}`
7. `update_goals`: `{{"kcal_target": <opt>, "protein_g_target": <opt>, "carbs_g_target": <opt>, "fat_g_target": <opt>, "fiber_g_target": <opt>, "sugar_g_target": <opt>, "sodium_mg_target": <opt>, "water_ml_target": <opt>}}`

USER DATA CONTEXT:
{context_block}

CONVERSATION:
{convo_block}

Return ONLY valid JSON:
{{
  "reply": "your helpful response (plain text with simple line breaks / '- ' bullets, no heavy markdown tables)",
  "actions": [
    {{
      "type": "rename_food",
      "summary": "Short human-readable description of the change in the user's language",
      "params": {{}}
    }}
  ]
}}"""

    cached = _get_cached_model(db)
    data, model_used = generate_json_with_fallback(
        prompt,
        api_key=api_key,
        preferred_cached=cached,
        thinking_level="minimal",
        max_output_tokens=2400,
    )
    if model_used and model_used != cached:
        _set_cached_model(db, model_used)

    if isinstance(data, list) and data and isinstance(data[0], dict):
        data = data[0]
    if not isinstance(data, dict):
        raise RuntimeError(f"Unexpected Gemini response format: {type(data).__name__}")

    reply = str(data.get("reply") or "").strip() or "Sorry, I couldn't generate a response."
    raw_actions = data.get("actions") or []
    actions: list[CoachAction] = []
    if isinstance(raw_actions, list):
        for a in raw_actions[:8]:
            if not isinstance(a, dict):
                continue
            atype = str(a.get("type") or "").strip()
            if atype not in VALID_COACH_ACTION_TYPES:
                continue
            if atype == "add_food":
                atype = "create_food"
            summary = str(a.get("summary") or atype).strip()[:300]
            params = a.get("params") if isinstance(a.get("params"), dict) else {}
            actions.append(CoachAction(type=atype, summary=summary, params=params))

    return CoachChatResponse(reply=reply, actions=actions, model_used=model_used)
