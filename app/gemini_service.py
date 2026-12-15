from __future__ import annotations

import json
import logging
from typing import Any

from sqlalchemy.orm import Session

from app.config import settings
from app.gemini_helper import generate_json_with_fallback
from app.models import AppState, Food, MealTemplate
from app.schemas import FoodCreate, ParsedFoodItem, ParseFoodResponse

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
        alias_part = f" | aliases: {f.aliases}" if f.aliases else ""
        brand_part = f" ({f.brand})" if f.brand else ""
        lib_lines.append(
            f"- id={f.id}: {f.name}{brand_part} | default={f.default_serving_g:g}g ({f.default_serving_label}){alias_part}"
        )

    templates = db.query(MealTemplate).order_by(MealTemplate.name.asc()).limit(50).all()
    tpl_lines = []
    for t in templates:
        parts = [f"food_id={it.food_id} ({it.food.name}, {it.grams:g}g)" for it in t.items if it.food]
        if parts:
            tpl_lines.append(f"- meal '{t.name}': " + ", ".join(parts))

    context = "PERSONAL FOOD LIBRARY:\n" + ("\n".join(lib_lines) if lib_lines else "(empty)")
    if tpl_lines:
        context += "\n\nSAVED MEAL TEMPLATES (expand into individual food_id items if mentioned):\n" + "\n".join(tpl_lines)
    return context, food_map


def parse_food_input(
    db: Session,
    text: str,
    default_meal_type: str = "snack",
) -> ParseFoodResponse:
    api_key = settings.GEMINI_API_KEY
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is not configured. Add it to your .env file.")

    library_context, food_map = _build_library_context(db)
    prompt = f"""You are a precise European/German nutrition logging assistant.
The user will dictate or type what they ate/drank (in English, German, or mixed).
Parse every food item and any plain water intake into structured JSON.

RULES:
1. Use European/German metric units ONLY (grams `g`, milliliters `ml`, `kcal`, sodium in `mg`).
   Note: European labels list fiber separately from carbohydrates (do NOT add fiber into carbs).
2. ALWAYS check PERSONAL FOOD LIBRARY first. If an item matches a saved food (by name, brand, or alias), set `food_id` to its exact integer ID.
   If the user mentions a SAVED MEAL TEMPLATE, expand it into its component items using their exact `food_id` and grams (scaled if the user said half/double).
3. If the user doesn't specify grams (e.g. "2 eggs", "a banana", "1 scoop whey", "a bowl of skyr"), use the library's `default` serving size or realistic European portion weights in grams.
4. For foods NOT in the library, set `food_id` to null and estimate realistic European per-100g nutrition values (`kcal_per_100g`, `protein_per_100g`, `carbs_per_100g`, `fat_per_100g`, `fiber_per_100g`, `sugar_per_100g`, `sodium_mg_per_100g`).
5. Detect `meal_type` if mentioned ("for breakfast"/"zum Frühstück" -> "breakfast", "lunch"/"Mittagessen" -> "lunch", "dinner"/"Abendessen" -> "dinner", otherwise use "{default_meal_type}").
6. If the user mentions drinking plain water (e.g. "500ml water", "ein Glas Wasser"), put the total milliliters in `water_ml` instead of adding water as a food item.

{library_context}

USER INPUT:
{text}

Return ONLY valid JSON matching this exact structure:
{{
  "items": [
    {{
      "food_id": 123 or null,
      "food_name": "Display name",
      "grams": 250,
      "meal_type": "breakfast" | "lunch" | "dinner" | "snack",
      "kcal_per_100g": 63,
      "protein_per_100g": 11.0,
      "carbs_per_100g": 4.0,
      "fat_per_100g": 0.2,
      "fiber_per_100g": 0.0,
      "sugar_per_100g": 4.0,
      "sodium_mg_per_100g": 40.0,
      "confidence": "high" | "medium" | "low",
      "notes": "short note e.g. '2 medium eggs (120g)'"
    }}
  ],
  "water_ml": 0,
  "reply": "Short friendly 1-sentence confirmation summary"
}}"""

    cached = _get_cached_model(db)
    data, model_used = generate_json_with_fallback(
        prompt,
        api_key=api_key,
        preferred_cached=cached,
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
    reply = str(data.get("reply") or "").strip()
    return ParseFoodResponse(
        items=parsed_items,
        water_ml=water_ml,
        reply=reply,
        model_used=model_used,
    )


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

    return FoodCreate(
        name=str(data.get("name") or query).strip()[:160],
        brand=str(data.get("brand") or "").strip()[:120],
        aliases=str(data.get("aliases") or "").strip()[:250],
        default_serving_g=max(1.0, _safe_float(data.get("default_serving_g"), 100.0)),
        default_serving_label=str(data.get("default_serving_label") or "100 g").strip()[:80],
        kcal_per_100g=round(_safe_float(data.get("kcal_per_100g")), 1),
        protein_per_100g=round(_safe_float(data.get("protein_per_100g")), 1),
        carbs_per_100g=round(_safe_float(data.get("carbs_per_100g")), 1),
        fat_per_100g=round(_safe_float(data.get("fat_per_100g")), 1),
        fiber_per_100g=round(_safe_float(data.get("fiber_per_100g")), 1),
        sugar_per_100g=round(_safe_float(data.get("sugar_per_100g")), 1),
        sodium_mg_per_100g=round(_safe_float(data.get("sodium_mg_per_100g")), 1),
        is_favorite=False,
    )
