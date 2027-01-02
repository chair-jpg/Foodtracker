from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import math
import re
import statistics
from contextlib import asynccontextmanager
from datetime import date, timedelta
from typing import Any

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import func, inspect, text
from sqlalchemy.orm import Session

from app.categories import infer_food_category, normalize_category
from app.config import BASE_DIR, settings
from app.database import Base, SessionLocal, engine, get_db
from app.gemini_service import (
    autofill_food_nutrition,
    coach_chat,
    parse_food_input,
    parse_library_input,
    transcribe_audio_input,
)
from app.models import AppState, Food, FoodLog, GoalSettings, MealTemplate, MealTemplateItem, WaterLog, WeightLog
from app.schemas import (
    AutofillFoodRequest,
    CoachApplyRequest,
    CoachApplyResponse,
    CoachChatRequest,
    CoachChatResponse,
    FoodCreate,
    FoodLogBatchCreate,
    FoodLogCreate,
    FoodLogOut,
    FoodLogUpdate,
    FoodOut,
    FoodUpdate,
    GoalSettingsSchema,
    LogMealTemplateRequest,
    LoginRequest,
    MealTemplateCreate,
    MealTemplateItemOut,
    MealTemplateOut,
    ParseAudioRequest,
    ParseFoodRequest,
    ParseFoodResponse,
    ParseLibraryRequest,
    ParseLibraryResponse,
    WaterLogCreate,
    WeightLogOut,
    WeightLogUpsert,
)
from app.seed import ensure_defaults

logging.basicConfig(level=logging.INFO)
LOG = logging.getLogger(__name__)

SESSION_COOKIE = "ft_session"


def _expected_token() -> str:
    return hmac.new(
        settings.SESSION_SECRET.encode("utf-8"),
        settings.APP_PASSWORD.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def _is_authenticated(request: Request) -> bool:
    if not settings.APP_PASSWORD:
        return True
    token = request.cookies.get(SESSION_COOKIE, "")
    return hmac.compare_digest(token, _expected_token())


_db_initialized = False


_WATER_MIGRATION_KEY = "migration_water_250_to_300_v1"
_WATER_MIGRATION_START = "2026-12-13"
_WATER_MIGRATION_END = "2026-12-27"


def _migrate_water_250_to_300(db: Session) -> int:
    """One-time fix: convert 250 ml water entries from the last 2 weeks to 300 ml."""
    if db.query(AppState).filter(AppState.key == _WATER_MIGRATION_KEY).first():
        return 0
    updated = (
        db.query(WaterLog)
        .filter(
            WaterLog.amount_ml == 250,
            WaterLog.log_date >= _WATER_MIGRATION_START,
            WaterLog.log_date <= _WATER_MIGRATION_END,
        )
        .update({WaterLog.amount_ml: 300}, synchronize_session=False)
    )
    db.add(AppState(key=_WATER_MIGRATION_KEY, value=f"updated:{updated}"))
    db.commit()
    return int(updated)


def _ensure_db_ready() -> None:
    global _db_initialized
    if _db_initialized:
        return
    Base.metadata.create_all(bind=engine)
    # Safe column migration for existing SQLite / Postgres DBs
    cols = {c["name"] for c in inspect(engine).get_columns("foods")}
    if "category" not in cols:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE foods ADD COLUMN category VARCHAR(40) NOT NULL DEFAULT ''"))
    db = SessionLocal()
    try:
        ensure_defaults(db)
        _migrate_water_250_to_300(db)
    finally:
        db.close()
    _db_initialized = True


@asynccontextmanager
async def lifespan(_: FastAPI):
    _ensure_db_ready()
    yield


app = FastAPI(title="FoodTracker", version="1.0.0", lifespan=lifespan)

PUBLIC_API_PATHS = {
    "/api/health",
    "/api/auth/status",
    "/api/auth/login",
    "/api/auth/logout",
}


@app.middleware("http")
async def auth_middleware(request: Request, call_next):
    _ensure_db_ready()
    path = request.url.path
    if settings.APP_PASSWORD and path.startswith("/api/") and path not in PUBLIC_API_PATHS:
        if not _is_authenticated(request):
            return JSONResponse(status_code=401, content={"detail": "Authentication required"})
    return await call_next(request)


# ---------- Health & Auth ----------
@app.get("/api/health")
def health():
    return {
        "status": "ok",
        "gemini_configured": bool(settings.GEMINI_API_KEY),
        "auth_enabled": bool(settings.APP_PASSWORD),
    }


@app.get("/api/auth/status")
def auth_status(request: Request):
    return {
        "auth_enabled": bool(settings.APP_PASSWORD),
        "authenticated": _is_authenticated(request),
        "gemini_configured": bool(settings.GEMINI_API_KEY),
    }


@app.post("/api/auth/login")
def login(payload: LoginRequest, response: Response):
    if not settings.APP_PASSWORD:
        return {"authenticated": True}
    if not hmac.compare_digest(payload.password, settings.APP_PASSWORD):
        raise HTTPException(status_code=401, detail="Invalid password")
    response.set_cookie(
        key=SESSION_COOKIE,
        value=_expected_token(),
        httponly=True,
        samesite="lax",
        max_age=60 * 60 * 24 * 30,
    )
    return {"authenticated": True}


@app.post("/api/auth/logout")
def logout(response: Response):
    response.delete_cookie(SESSION_COOKIE)
    return {"authenticated": False}


# ---------- Foods (Personal Library) ----------
def _norm_food_key(value: str | None) -> str:
    return " ".join((value or "").strip().lower().split())


def _is_generic_brand(brand: str | None) -> bool:
    return _norm_food_key(brand) in {"", "generic", "generic de", "generic eu", "fresh"}


@app.get("/api/foods", response_model=list[FoodOut])
def list_foods(q: str = "", db: Session = Depends(get_db)):
    query = db.query(Food)
    if q.strip():
        like = f"%{q.strip()}%"
        query = query.filter(
            Food.name.ilike(like) | Food.brand.ilike(like) | Food.aliases.ilike(like)
        )
    return query.order_by(func.lower(Food.name).asc(), func.lower(Food.brand).asc(), Food.id.asc()).all()


@app.post("/api/foods", response_model=FoodOut, status_code=201)
def create_food(payload: FoodCreate, db: Session = Depends(get_db)):
    data = payload.model_dump()
    data["name"] = data["name"].strip()
    data["brand"] = data.get("brand", "").strip()
    cat = normalize_category(data.get("category"))
    if not cat:
        cat = infer_food_category(
            data["name"],
            data.get("brand", ""),
            data.get("aliases", ""),
            data.get("kcal_per_100g", 0.0),
            data.get("protein_per_100g", 0.0),
            data.get("carbs_per_100g", 0.0),
            data.get("fat_per_100g", 0.0),
        )
    data["category"] = cat

    # Prevent exact duplicates (same normalized name + same or generic/empty brand)
    norm_name = _norm_food_key(data["name"])
    norm_brand = _norm_food_key(data["brand"])
    existing_candidates = db.query(Food).filter(func.lower(func.trim(Food.name)) == norm_name).all()
    duplicate = None
    for cand in existing_candidates:
        c_brand = _norm_food_key(cand.brand)
        if c_brand == norm_brand or _is_generic_brand(cand.brand) or _is_generic_brand(data["brand"]):
            duplicate = cand
            break

    if duplicate is not None:
        for k, v in data.items():
            if k == "brand" and _is_generic_brand(v) and not _is_generic_brand(duplicate.brand):
                continue
            if k == "aliases" and not v and duplicate.aliases:
                continue
            setattr(duplicate, k, v)
        db.commit()
        db.refresh(duplicate)
        return duplicate

    food = Food(**data)
    db.add(food)
    db.commit()
    db.refresh(food)
    return food


@app.put("/api/foods/{food_id}", response_model=FoodOut)
def update_food(food_id: int, payload: FoodUpdate, db: Session = Depends(get_db)):
    food = db.get(Food, food_id)
    if not food:
        raise HTTPException(status_code=404, detail="Food not found")
    updates = payload.model_dump(exclude_unset=True)
    for k, v in updates.items():
        if k == "category":
            continue
        setattr(food, k, v)
    if "category" in updates:
        cat = normalize_category(updates["category"])
        food.category = cat or infer_food_category(
            food.name,
            food.brand,
            food.aliases,
            food.kcal_per_100g,
            food.protein_per_100g,
            food.carbs_per_100g,
            food.fat_per_100g,
        )
    db.commit()
    db.refresh(food)
    return food


@app.delete("/api/foods/{food_id}")
def delete_food(food_id: int, db: Session = Depends(get_db)):
    food = db.get(Food, food_id)
    if not food:
        raise HTTPException(status_code=404, detail="Food not found")
    db.delete(food)
    db.commit()
    return {"deleted": True}


@app.post("/api/foods/autofill", response_model=FoodCreate)
def autofill_food(payload: AutofillFoodRequest, db: Session = Depends(get_db)):
    try:
        return autofill_food_nutrition(db, payload.query)
    except Exception as exc:
        LOG.exception("Gemini autofill failed")
        raise HTTPException(status_code=502, detail=str(exc))


# ---------- Meal Templates ----------
def _serialize_template(t: MealTemplate) -> MealTemplateOut:
    items_out: list[MealTemplateItemOut] = []
    tot_g = tot_k = tot_p = tot_c = tot_f = 0.0
    for it in t.items:
        if not it.food:
            continue
        fac = it.grams / 100.0
        k = round(it.food.kcal_per_100g * fac, 1)
        p = round(it.food.protein_per_100g * fac, 1)
        c = round(it.food.carbs_per_100g * fac, 1)
        f = round(it.food.fat_per_100g * fac, 1)
        tot_g += it.grams
        tot_k += k
        tot_p += p
        tot_c += c
        tot_f += f
        items_out.append(
            MealTemplateItemOut(
                id=it.id,
                food_id=it.food_id,
                food_name=it.food.name,
                grams=round(it.grams, 1),
                kcal=k,
                protein_g=p,
                carbs_g=c,
                fat_g=f,
            )
        )
    return MealTemplateOut(
        id=t.id,
        name=t.name,
        notes=t.notes,
        total_grams=round(tot_g, 1),
        total_kcal=round(tot_k, 1),
        total_protein_g=round(tot_p, 1),
        total_carbs_g=round(tot_c, 1),
        total_fat_g=round(tot_f, 1),
        items=items_out,
    )


@app.get("/api/meals", response_model=list[MealTemplateOut])
def list_meals(db: Session = Depends(get_db)):
    templates = db.query(MealTemplate).order_by(MealTemplate.name.asc()).all()
    return [_serialize_template(t) for t in templates]


@app.post("/api/meals", response_model=MealTemplateOut, status_code=201)
def create_meal(payload: MealTemplateCreate, db: Session = Depends(get_db)):
    tpl = MealTemplate(name=payload.name, notes=payload.notes)
    for item in payload.items:
        food = db.get(Food, item.food_id)
        if not food:
            raise HTTPException(status_code=404, detail=f"Food {item.food_id} not found")
        tpl.items.append(MealTemplateItem(food_id=item.food_id, grams=item.grams))
    db.add(tpl)
    db.commit()
    db.refresh(tpl)
    return _serialize_template(tpl)


@app.put("/api/meals/{meal_id}", response_model=MealTemplateOut)
def update_meal(meal_id: int, payload: MealTemplateCreate, db: Session = Depends(get_db)):
    tpl = db.get(MealTemplate, meal_id)
    if not tpl:
        raise HTTPException(status_code=404, detail="Meal template not found")
    tpl.name = payload.name
    tpl.notes = payload.notes
    tpl.items.clear()
    db.flush()
    for item in payload.items:
        food = db.get(Food, item.food_id)
        if not food:
            raise HTTPException(status_code=404, detail=f"Food {item.food_id} not found")
        tpl.items.append(MealTemplateItem(food_id=item.food_id, grams=item.grams))
    db.commit()
    db.refresh(tpl)
    return _serialize_template(tpl)


@app.delete("/api/meals/{meal_id}")
def delete_meal(meal_id: int, db: Session = Depends(get_db)):
    tpl = db.get(MealTemplate, meal_id)
    if not tpl:
        raise HTTPException(status_code=404, detail="Meal template not found")
    db.delete(tpl)
    db.commit()
    return {"deleted": True}


@app.post("/api/meals/{meal_id}/log", response_model=list[FoodLogOut])
def log_meal_template(meal_id: int, payload: LogMealTemplateRequest, db: Session = Depends(get_db)):
    tpl = db.get(MealTemplate, meal_id)
    if not tpl:
        raise HTTPException(status_code=404, detail="Meal template not found")
    created: list[FoodLog] = []
    for it in tpl.items:
        if not it.food:
            continue
        grams = round(it.grams * payload.multiplier, 1)
        fac = grams / 100.0
        entry = FoodLog(
            log_date=payload.log_date,
            meal_type=payload.meal_type,
            food_id=it.food.id,
            food_name=it.food.name,
            grams=grams,
            kcal=round(it.food.kcal_per_100g * fac, 1),
            protein_g=round(it.food.protein_per_100g * fac, 1),
            carbs_g=round(it.food.carbs_per_100g * fac, 1),
            fat_g=round(it.food.fat_per_100g * fac, 1),
            fiber_g=round(it.food.fiber_per_100g * fac, 1),
            sugar_g=round(it.food.sugar_per_100g * fac, 1),
            sodium_mg=round(it.food.sodium_mg_per_100g * fac, 1),
            source="meal_template",
            notes=f"Meal: {tpl.name}",
        )
        db.add(entry)
        created.append(entry)
    db.commit()
    for c in created:
        db.refresh(c)
    return created


# ---------- Food Logs ----------
def _build_log_entry(payload: FoodLogCreate, db: Session) -> FoodLog:
    food = db.get(Food, payload.food_id) if payload.food_id else None
    if payload.food_id and not food:
        raise HTTPException(status_code=404, detail=f"Food {payload.food_id} not found")

    grams = payload.grams
    if food is not None and grams <= 0:
        grams = food.default_serving_g

    fac = grams / 100.0
    if food is not None:
        is_meal_component = payload.source == "meal_template" or (payload.notes or "").startswith("Meal: ")
        if not is_meal_component:
            food.use_count += 1
        food_name = payload.food_name or food.name
        kcal = payload.kcal if payload.kcal is not None else round(food.kcal_per_100g * fac, 1)
        protein = payload.protein_g if payload.protein_g is not None else round(food.protein_per_100g * fac, 1)
        carbs = payload.carbs_g if payload.carbs_g is not None else round(food.carbs_per_100g * fac, 1)
        fat = payload.fat_g if payload.fat_g is not None else round(food.fat_per_100g * fac, 1)
        fiber = payload.fiber_g if payload.fiber_g is not None else round(food.fiber_per_100g * fac, 1)
        sugar = payload.sugar_g if payload.sugar_g is not None else round(food.sugar_per_100g * fac, 1)
        sodium = payload.sodium_mg if payload.sodium_mg is not None else round(food.sodium_mg_per_100g * fac, 1)
        source = payload.source if payload.source != "manual" else "library"
    else:
        food_name = (payload.food_name or "").strip() or "Quick entry"
        kcal = payload.kcal or 0.0
        protein = payload.protein_g or 0.0
        carbs = payload.carbs_g or 0.0
        fat = payload.fat_g or 0.0
        fiber = payload.fiber_g or 0.0
        sugar = payload.sugar_g or 0.0
        sodium = payload.sodium_mg or 0.0
        source = payload.source

    return FoodLog(
        log_date=payload.log_date,
        meal_type=payload.meal_type,
        food_id=food.id if food else None,
        food_name=food_name,
        grams=round(grams, 1),
        kcal=round(kcal, 1),
        protein_g=round(protein, 1),
        carbs_g=round(carbs, 1),
        fat_g=round(fat, 1),
        fiber_g=round(fiber, 1),
        sugar_g=round(sugar, 1),
        sodium_mg=round(sodium, 1),
        source=source,
        notes=payload.notes,
    )


@app.post("/api/logs", response_model=FoodLogOut, status_code=201)
def create_log(payload: FoodLogCreate, db: Session = Depends(get_db)):
    entry = _build_log_entry(payload, db)
    db.add(entry)
    db.commit()
    db.refresh(entry)
    return entry


@app.post("/api/logs/batch", response_model=list[FoodLogOut], status_code=201)
def create_logs_batch(payload: FoodLogBatchCreate, db: Session = Depends(get_db)):
    entries = [_build_log_entry(item, db) for item in payload.items]
    for e in entries:
        db.add(e)
    db.commit()
    for e in entries:
        db.refresh(e)
    return entries


@app.put("/api/logs/{log_id}", response_model=FoodLogOut)
def update_log(log_id: int, payload: FoodLogUpdate, db: Session = Depends(get_db)):
    entry = db.get(FoodLog, log_id)
    if not entry:
        raise HTTPException(status_code=404, detail="Log entry not found")

    data = payload.model_dump(exclude_unset=True)
    # If grams changed and macros were not explicitly provided, scale proportionally
    if "grams" in data and entry.grams > 0 and not any(
        k in data for k in ("kcal", "protein_g", "carbs_g", "fat_g", "fiber_g", "sugar_g", "sodium_mg")
    ):
        ratio = data["grams"] / entry.grams
        entry.kcal = round(entry.kcal * ratio, 1)
        entry.protein_g = round(entry.protein_g * ratio, 1)
        entry.carbs_g = round(entry.carbs_g * ratio, 1)
        entry.fat_g = round(entry.fat_g * ratio, 1)
        entry.fiber_g = round(entry.fiber_g * ratio, 1)
        entry.sugar_g = round(entry.sugar_g * ratio, 1)
        entry.sodium_mg = round(entry.sodium_mg * ratio, 1)
        entry.grams = round(data["grams"], 1)
        data.pop("grams")

    for k, v in data.items():
        setattr(entry, k, v)
    db.commit()
    db.refresh(entry)
    return entry


@app.delete("/api/logs/{log_id}")
def delete_log(log_id: int, db: Session = Depends(get_db)):
    entry = db.get(FoodLog, log_id)
    if not entry:
        raise HTTPException(status_code=404, detail="Log entry not found")
    db.delete(entry)
    db.commit()
    return {"deleted": True}


# ---------- Day Summary ----------
@app.get("/api/day/{log_date}")
def get_day_summary(log_date: str, db: Session = Depends(get_db)):
    logs = (
        db.query(FoodLog)
        .filter(FoodLog.log_date == log_date)
        .order_by(FoodLog.created_at.desc(), FoodLog.id.desc())
        .all()
    )
    totals = {
        "kcal": round(sum(x.kcal for x in logs), 1),
        "protein_g": round(sum(x.protein_g for x in logs), 1),
        "carbs_g": round(sum(x.carbs_g for x in logs), 1),
        "fat_g": round(sum(x.fat_g for x in logs), 1),
        "fiber_g": round(sum(x.fiber_g for x in logs), 1),
        "sugar_g": round(sum(x.sugar_g for x in logs), 1),
        "sodium_mg": round(sum(x.sodium_mg for x in logs), 1),
    }
    water_ml = (
        db.query(func.coalesce(func.sum(WaterLog.amount_ml), 0))
        .filter(WaterLog.log_date == log_date)
        .scalar()
        or 0
    )
    weight_row = db.query(WeightLog).filter(WeightLog.log_date == log_date).first()
    goals = db.get(GoalSettings, 1)
    if goals is None:
        goals = GoalSettings(id=1)
        db.add(goals)
        db.commit()
        db.refresh(goals)

    # Quick foods: rank by standalone logs ONLY (exclude ingredients logged only inside Meal templates)
    standalone_rows = (
        db.query(FoodLog.food_id, func.count(FoodLog.id).label("cnt"))
        .filter(
            FoodLog.food_id.isnot(None),
            FoodLog.source != "meal_template",
            ~FoodLog.notes.like("Meal: %"),
        )
        .group_by(FoodLog.food_id)
        .order_by(func.count(FoodLog.id).desc())
        .limit(5)
        .all()
    )
    standalone_ids = [r[0] for r in standalone_rows]
    if standalone_ids:
        foods_by_id = {f.id: f for f in db.query(Food).filter(Food.id.in_(standalone_ids)).all()}
        quick_foods = [foods_by_id[fid] for fid in standalone_ids if fid in foods_by_id]
    else:
        quick_foods = (
            db.query(Food)
            .order_by(Food.is_favorite.desc(), Food.name.asc())
            .limit(5)
            .all()
        )

    # Also include most-used saved meal templates (counted from food_logs)
    templates = db.query(MealTemplate).all()
    tpl_counts: dict[str, int] = {}
    if templates:
        rows = (
            db.query(FoodLog.notes, func.count(FoodLog.id))
            .filter(FoodLog.source == "meal_template")
            .group_by(FoodLog.notes)
            .all()
        )
        tpl_counts = {note: cnt for note, cnt in rows}
    quick_meals = sorted(
        [_serialize_template(t).model_dump() | {"use_count": tpl_counts.get(f"Meal: {t.name}", 0)} for t in templates],
        key=lambda m: (m["use_count"], m["name"]),
        reverse=True,
    )[:3]

    return {
        "log_date": log_date,
        "logs": [FoodLogOut.model_validate(x).model_dump() for x in logs],
        "totals": totals,
        "water_ml": max(0, int(water_ml)),
        "weight_kg": weight_row.weight_kg if weight_row else None,
        "goals": GoalSettingsSchema.model_validate(goals).model_dump(),
        "quick_foods": [FoodOut.model_validate(f).model_dump() for f in quick_foods],
        "quick_meals": quick_meals,
    }


# ---------- Water ----------
@app.post("/api/water")
def add_water(payload: WaterLogCreate, db: Session = Depends(get_db)):
    db.add(WaterLog(log_date=payload.log_date, amount_ml=payload.amount_ml))
    db.commit()
    total = (
        db.query(func.coalesce(func.sum(WaterLog.amount_ml), 0))
        .filter(WaterLog.log_date == payload.log_date)
        .scalar()
        or 0
    )
    return {"log_date": payload.log_date, "water_ml": max(0, int(total))}


@app.put("/api/water/{log_date}")
def set_water(log_date: str, payload: WaterLogCreate, db: Session = Depends(get_db)):
    db.query(WaterLog).filter(WaterLog.log_date == log_date).delete()
    amt = max(0, int(payload.amount_ml))
    if amt > 0:
        db.add(WaterLog(log_date=log_date, amount_ml=amt))
    db.commit()
    return {"log_date": log_date, "water_ml": amt}


@app.delete("/api/water/{log_date}")
def delete_water(log_date: str, db: Session = Depends(get_db)):
    db.query(WaterLog).filter(WaterLog.log_date == log_date).delete()
    db.commit()
    return {"log_date": log_date, "water_ml": 0}


# ---------- Weight ----------
@app.get("/api/weights", response_model=list[WeightLogOut])
def list_weights(limit: int = Query(default=90, ge=1, le=730), db: Session = Depends(get_db)):
    return (
        db.query(WeightLog)
        .order_by(WeightLog.log_date.desc())
        .limit(limit)
        .all()
    )


@app.post("/api/weights", response_model=WeightLogOut)
def upsert_weight(payload: WeightLogUpsert, db: Session = Depends(get_db)):
    row = db.query(WeightLog).filter(WeightLog.log_date == payload.log_date).first()
    if row is None:
        row = WeightLog(log_date=payload.log_date, weight_kg=round(payload.weight_kg, 2), notes=payload.notes)
        db.add(row)
    else:
        row.weight_kg = round(payload.weight_kg, 2)
        row.notes = payload.notes
    db.commit()
    db.refresh(row)
    return row


@app.delete("/api/weights/{log_date}")
def delete_weight(log_date: str, db: Session = Depends(get_db)):
    row = db.query(WeightLog).filter(WeightLog.log_date == log_date).first()
    if not row:
        raise HTTPException(status_code=404, detail="Weight entry not found")
    db.delete(row)
    db.commit()
    return {"deleted": True}


# ---------- Goals ----------
@app.get("/api/goals", response_model=GoalSettingsSchema)
def get_goals(db: Session = Depends(get_db)):
    goals = db.get(GoalSettings, 1)
    if goals is None:
        goals = GoalSettings(id=1)
        db.add(goals)
        db.commit()
        db.refresh(goals)
    return goals


@app.put("/api/goals", response_model=GoalSettingsSchema)
def update_goals(payload: GoalSettingsSchema, db: Session = Depends(get_db)):
    goals = db.get(GoalSettings, 1)
    if goals is None:
        goals = GoalSettings(id=1)
        db.add(goals)
    for k, v in payload.model_dump().items():
        setattr(goals, k, v)
    db.commit()
    db.refresh(goals)
    return goals


# ---------- Analytics & Curves ----------
def _compute_period_trend_weight_change(
    weight_by_day: dict[str, float],
    end_date: date,
    display_days: int,
    half_life_days: float = 7.0,
    max_step_kg: float = 0.7,
) -> dict[str, Any]:
    """Compute outlier-clamped continuous EWMA trend weight change over the selected display window."""
    sorted_w = sorted(
        (date.fromisoformat(ds), float(v))
        for ds, v in weight_by_day.items()
        if ds <= end_date.isoformat()
    )
    if len(sorted_w) < 2:
        return {
            "period_weight_change_kg": None,
            "period_monthly_rate_kg": None,
            "period_weigh_ins": len(sorted_w),
        }

    period_start = end_date - timedelta(days=display_days - 1)
    period_weigh_ins = sum(1 for d, _ in sorted_w if period_start <= d <= end_date)
    if period_weigh_ins == 0:
        return {
            "period_weight_change_kg": None,
            "period_monthly_rate_kg": None,
            "period_weigh_ins": 0,
        }

    tau = half_life_days / math.log(2.0)
    t_dates: list[date] = []
    t_vals: list[float] = []
    t_val = sorted_w[0][1]
    prev_d = sorted_w[0][0]
    for d, w in sorted_w:
        dt = max(1, (d - prev_d).days)
        alpha = 1.0 - math.exp(-dt / tau)
        diff = max(-max_step_kg, min(max_step_kg, w - t_val))
        t_val = t_val + alpha * diff
        t_dates.append(d)
        t_vals.append(t_val)
        prev_d = d

    def _interp_trend(target: date) -> float:
        if target <= t_dates[0]:
            return t_vals[0]
        if target >= t_dates[-1]:
            return t_vals[-1]
        for idx in range(len(t_dates) - 1):
            if t_dates[idx] <= target <= t_dates[idx + 1]:
                span = (t_dates[idx + 1] - t_dates[idx]).days
                frac = (target - t_dates[idx]).days / span if span > 0 else 0.0
                return t_vals[idx] * (1.0 - frac) + t_vals[idx + 1] * frac
        return t_vals[-1]

    anchor_start = max(end_date - timedelta(days=display_days), t_dates[0])
    anchor_end = min(end_date, t_dates[-1])
    eff_days = (anchor_end - anchor_start).days
    if eff_days < 1:
        return {
            "period_weight_change_kg": None,
            "period_monthly_rate_kg": None,
            "period_weigh_ins": period_weigh_ins,
        }

    delta = _interp_trend(anchor_end) - _interp_trend(anchor_start)
    rate_mo = (delta / eff_days) * 30.0
    return {
        "period_weight_change_kg": round(delta, 2),
        "period_monthly_rate_kg": round(rate_mo, 2),
        "period_weigh_ins": period_weigh_ins,
    }


def _compute_energy_balance(
    nutrition_by_day: dict[str, dict[str, float]],
    weight_by_day: dict[str, float],
    end_date: date,
    display_days: int,
    max_lookback: int = 75,
    half_life_days: float = 25.0,
) -> dict[str, Any]:
    """Estimate maintenance (TDEE) via recency-weighted cumulative energy balance.

    Uses:
    - Active food-logging streak (stops at >7 consecutive unlogged food days)
    - Partial-day filtering (< max(400, 45% of median)) and local-median imputation
    - Cumulative energy balance z_t = weight_t - sum(intake_{<t}) / 7700
    - Theil-Sen initialization + Tukey biweight outlier rejection
    - Exponential recency decay (smooth, no 30-day cliff jumps)
    - Bayesian shrinkage toward a physiological TDEE prior (~34.5 kcal/kg)
    """
    kcal_per_kg = 7700.0
    lookback = max(max_lookback, min(display_days, 90))

    # 1. Collect food days in lookback and filter obvious partial logs
    all_pos_food: dict[date, float] = {}
    for i in range(lookback):
        d = end_date - timedelta(days=i)
        day_n = nutrition_by_day.get(d.isoformat())
        if day_n and float(day_n["kcal"]) > 0:
            all_pos_food[d] = float(day_n["kcal"])

    raw_valid = {d: k for d, k in all_pos_food.items() if k >= 400.0}
    if len(raw_valid) < 3:
        raw_valid = all_pos_food

    if len(raw_valid) < 3:
        w_cnt = sum(1 for i in range(lookback) if (end_date - timedelta(days=i)).isoformat() in weight_by_day)
        return {
            "sufficient_data": False,
            "food_days": len(raw_valid),
            "weigh_ins": w_cnt,
            "span_days": 0,
            "baseline_days": lookback,
            "display_days": display_days,
        }

    med_all = statistics.median(raw_valid.values())
    min_clean_kcal = max(400.0, 0.45 * med_all)
    clean_food = {d: k for d, k in raw_valid.items() if k >= min_clean_kcal}
    if len(clean_food) < 3:
        clean_food = raw_valid

    # 2. Walk backward from end_date, stopping if we hit a food-logging gap > 7 consecutive days
    streak_start = end_date
    found_food = 0
    gap = 0
    for i in range(lookback):
        d = end_date - timedelta(days=i)
        if d in clean_food:
            streak_start = d
            found_food += 1
            gap = 0
        else:
            gap += 1
            if gap > 7 and found_food >= 3:
                break

    # Include up to 3 days before streak_start so an anchor weigh-in right before logging resumed counts
    win_start = streak_start - timedelta(days=3)
    n_days = (end_date - win_start).days + 1
    dates = [win_start + timedelta(days=i) for i in range(n_days)]
    streak_food = {d: clean_food[d] for d in dates if d in clean_food}

    # 3. Impute isolated missed/partial days inside the active streak with local rolling median
    streak_med = statistics.median(streak_food.values())
    daily_intake: list[float] = []
    for i, d in enumerate(dates):
        if d in streak_food:
            daily_intake.append(streak_food[d])
        else:
            near = [
                streak_food[dates[j]]
                for j in range(max(0, i - 5), min(n_days, i + 6))
                if dates[j] in streak_food
            ]
            daily_intake.append(statistics.median(near) if near else streak_med)

    # Cumulative intake in kg-equivalents eaten BEFORE day i's morning weigh-in
    cum_kg: list[float] = [0.0] * n_days
    acc = 0.0
    for i in range(n_days):
        cum_kg[i] = acc / kcal_per_kg
        acc += daily_intake[i]

    pts = [(i, float(weight_by_day[d.isoformat()]), cum_kg[i]) for i, d in enumerate(dates) if d.isoformat() in weight_by_day]
    span_days = (pts[-1][0] - pts[0][0] + 1) if len(pts) >= 2 else 0

    if len(pts) < 2 or span_days < 4 or len(streak_food) < 3:
        return {
            "sufficient_data": False,
            "food_days": len(streak_food),
            "weigh_ins": len(pts),
            "span_days": span_days,
            "baseline_days": n_days,
            "display_days": display_days,
        }

    # 4. Pairwise Theil-Sen slope on z_i = y_i - cum_kg[i] = W0 - (TDEE/7700) * x_i
    pair_slopes: list[float] = []
    for a in range(len(pts)):
        for b in range(a + 1, len(pts)):
            dx = pts[b][0] - pts[a][0]
            if dx >= 2:
                dz = (pts[b][1] - pts[b][2]) - (pts[a][1] - pts[a][2])
                pair_slopes.append(dz / dx)
    if not pair_slopes:
        for a in range(len(pts)):
            for b in range(a + 1, len(pts)):
                dx = pts[b][0] - pts[a][0]
                if dx >= 1:
                    dz = (pts[b][1] - pts[b][2]) - (pts[a][1] - pts[a][2])
                    pair_slopes.append(dz / dx)

    med_w = statistics.median(y for _, y, _ in pts)
    tdee_prior = 34.5 * med_w
    slope_z_prior = -tdee_prior / kcal_per_kg
    lam_t = 165.0  # (7700 * 0.5 / 300)^2

    init_slope_z = statistics.median(pair_slopes) if pair_slopes else slope_z_prior
    intercept0 = statistics.median((y - ck) - init_slope_z * x for x, y, ck in pts)

    # 5. Tukey biweight outlier weights + exponential recency decay
    c_tukey = 1.2  # kg: spikes >= 1.2 kg off the energy-balance trend are zeroed out
    rob_w: list[float] = []
    for x, y, ck in pts:
        r = abs((y - ck) - (intercept0 + init_slope_z * x))
        if r >= c_tukey:
            rob_w.append(0.0)
        else:
            u = 1.0 - (r / c_tukey) ** 2
            rob_w.append(u * u)
    if sum(rob_w) <= 0:
        rob_w = [1.0] * len(pts)

    decay = math.log(2.0) / half_life_days
    max_x = n_days - 1
    base_w = [math.exp(-decay * (max_x - x)) for x, _, _ in pts]
    eff_w = [bw * rw for bw, rw in zip(base_w, rob_w)]
    sw = sum(eff_w)
    if sw <= 0:
        eff_w = base_w
        sw = sum(eff_w)

    mx = sum(wi * x for wi, (x, _, _) in zip(eff_w, pts)) / sw
    mz = sum(wi * (y - ck) for wi, (_, y, ck) in zip(eff_w, pts)) / sw
    denom = sum(wi * (x - mx) ** 2 for wi, (x, _, _) in zip(eff_w, pts))
    num = sum(wi * (x - mx) * ((y - ck) - mz) for wi, (x, y, ck) in zip(eff_w, pts))

    # MAP shrinkage toward physiological TDEE prior (NOT toward slope=0)
    slope_z = (num + lam_t * slope_z_prior) / (denom + lam_t)
    estimated_tdee = max(800.0, -slope_z * kcal_per_kg)

    # 6. Display-period average intake ("You Ate" ring stays tied to selected 7d/14d/30d/90d tab)
    disp_start = end_date - timedelta(days=display_days - 1)
    disp_clean = [clean_food[disp_start + timedelta(days=i)] for i in range(display_days) if (disp_start + timedelta(days=i)) in clean_food]
    if not disp_clean:
        disp_clean = [
            float(nutrition_by_day[(disp_start + timedelta(days=i)).isoformat()]["kcal"])
            for i in range(display_days)
            if (disp_start + timedelta(days=i)).isoformat() in nutrition_by_day
            and float(nutrition_by_day[(disp_start + timedelta(days=i)).isoformat()]["kcal"]) > 0
        ]
    avg_intake_kcal = (sum(disp_clean) / len(disp_clean)) if disp_clean else streak_med
    daily_balance_kcal = avg_intake_kcal - estimated_tdee

    # 7. Observed robust scale trend rate (using the same outlier & recency weights, damped when noisy)
    my = sum(wi * y for wi, (_, y, _) in zip(eff_w, pts)) / sw
    num_y = sum(wi * (x - mx) * (y - my) for wi, (x, y, _) in zip(eff_w, pts))
    lam_w = 150.0
    slope_kg_per_day = num_y / (denom + lam_w) if denom > 0 else 0.0

    surplus_0_5 = round(0.5 * kcal_per_kg / 30.0)
    surplus_1_0 = round(1.0 * kcal_per_kg / 30.0)
    confidence = "high" if denom >= 400 else ("medium" if denom >= 120 else "low")
    baseline_days = (end_date - streak_start).days + 1
    expected_monthly_rate_kg = round(round(daily_balance_kcal) * 30.0 / kcal_per_kg, 2)
    period_trend = _compute_period_trend_weight_change(weight_by_day, end_date, display_days)

    return {
        "sufficient_data": True,
        "food_days": len(streak_food),
        "weigh_ins": len(pts),
        "span_days": span_days,
        "baseline_days": baseline_days,
        "display_days": display_days,
        "confidence": confidence,
        "avg_intake_kcal": round(avg_intake_kcal),
        "estimated_tdee_kcal": round(estimated_tdee),
        "daily_balance_kcal": round(daily_balance_kcal),
        "expected_monthly_rate_kg": expected_monthly_rate_kg,
        "monthly_rate_kg": round(slope_kg_per_day * 30.0, 2),
        "weekly_rate_kg": round(slope_kg_per_day * 7.0, 2),
        "period_weight_change_kg": period_trend["period_weight_change_kg"],
        "period_monthly_rate_kg": period_trend["period_monthly_rate_kg"],
        "period_weigh_ins": period_trend["period_weigh_ins"],
        "target_maintain_kcal": round(estimated_tdee),
        "target_gain_0_5_kcal": round(estimated_tdee + surplus_0_5),
        "target_gain_1_0_kcal": round(estimated_tdee + surplus_1_0),
        "surplus_0_5_kcal": surplus_0_5,
        "surplus_1_0_kcal": surplus_1_0,
    }


@app.get("/api/analytics")
def get_analytics(days: int = Query(default=30, ge=7, le=365), db: Session = Depends(get_db)):
    end_date = date.today() - timedelta(days=1)
    start_date = end_date - timedelta(days=days - 1)
    # Fetch extra history so 7-day rolling averages and decoupled energy-balance lookback have full context
    query_start = (end_date - timedelta(days=max(days + 6, 80))).isoformat()
    end_str = end_date.isoformat()

    log_rows = (
        db.query(
            FoodLog.log_date,
            func.sum(FoodLog.kcal).label("kcal"),
            func.sum(FoodLog.protein_g).label("protein_g"),
            func.sum(FoodLog.carbs_g).label("carbs_g"),
            func.sum(FoodLog.fat_g).label("fat_g"),
            func.sum(FoodLog.fiber_g).label("fiber_g"),
            func.sum(FoodLog.sugar_g).label("sugar_g"),
            func.sum(FoodLog.sodium_mg).label("sodium_mg"),
        )
        .filter(FoodLog.log_date >= query_start, FoodLog.log_date <= end_str)
        .group_by(FoodLog.log_date)
        .all()
    )
    nutrition_by_day: dict[str, dict[str, float]] = {
        r.log_date: {
            "kcal": round(float(r.kcal or 0), 1),
            "protein_g": round(float(r.protein_g or 0), 1),
            "carbs_g": round(float(r.carbs_g or 0), 1),
            "fat_g": round(float(r.fat_g or 0), 1),
            "fiber_g": round(float(r.fiber_g or 0), 1),
            "sugar_g": round(float(r.sugar_g or 0), 1),
            "sodium_mg": round(float(r.sodium_mg or 0), 1),
        }
        for r in log_rows
    }

    weight_rows = (
        db.query(WeightLog)
        .filter(WeightLog.log_date <= end_str)
        .order_by(WeightLog.log_date.asc())
        .all()
    )
    weight_by_day = {w.log_date: float(w.weight_kg) for w in weight_rows}

    water_rows = (
        db.query(
            WaterLog.log_date,
            func.sum(WaterLog.amount_ml).label("water_ml"),
        )
        .filter(WaterLog.log_date >= query_start, WaterLog.log_date <= end_str)
        .group_by(WaterLog.log_date)
        .all()
    )
    water_by_day = {r.log_date: max(0, int(r.water_ml or 0)) for r in water_rows if (r.water_ml or 0) > 0}

    all_dates = [start_date - timedelta(days=6) + timedelta(days=i) for i in range(days + 6)]
    daily_series: list[dict[str, Any]] = []

    for idx, d in enumerate(all_dates):
        if d < start_date:
            continue
        ds = d.isoformat()
        window_dates = [all_dates[j].isoformat() for j in range(max(0, idx - 6), idx + 1)]

        # 7-day rolling averages over logged days in the window
        kcal_vals = [nutrition_by_day[wd]["kcal"] for wd in window_dates if wd in nutrition_by_day]
        prot_vals = [nutrition_by_day[wd]["protein_g"] for wd in window_dates if wd in nutrition_by_day]
        w_vals = [weight_by_day[wd] for wd in window_dates if wd in weight_by_day]
        water_vals = [water_by_day[wd] for wd in window_dates if wd in water_by_day]

        day_nutr = nutrition_by_day.get(ds)
        daily_series.append(
            {
                "date": ds,
                "kcal": day_nutr["kcal"] if day_nutr else None,
                "protein_g": day_nutr["protein_g"] if day_nutr else None,
                "carbs_g": day_nutr["carbs_g"] if day_nutr else None,
                "fat_g": day_nutr["fat_g"] if day_nutr else None,
                "fiber_g": day_nutr["fiber_g"] if day_nutr else None,
                "sugar_g": day_nutr["sugar_g"] if day_nutr else None,
                "sodium_mg": day_nutr["sodium_mg"] if day_nutr else None,
                "kcal_7d_avg": round(sum(kcal_vals) / len(kcal_vals), 1) if kcal_vals else None,
                "protein_7d_avg": round(sum(prot_vals) / len(prot_vals), 1) if prot_vals else None,
                "weight_kg": weight_by_day.get(ds),
                "weight_7d_avg": round(sum(w_vals) / len(w_vals), 2) if w_vals else None,
                "water_ml": water_by_day.get(ds),
                "water_7d_avg": round(sum(water_vals) / len(water_vals)) if water_vals else None,
            }
        )

    # ISO weekly averages (Mon-Sun)
    weeks: dict[str, dict[str, list[float]]] = {}
    for row in daily_series:
        d_obj = date.fromisoformat(row["date"])
        iso_y, iso_w, _ = d_obj.isocalendar()
        wk = f"{iso_y}-W{iso_w:02d}"
        bucket = weeks.setdefault(wk, {"kcal": [], "protein": [], "carbs": [], "fat": [], "weight": [], "water": []})
        if row["kcal"] is not None:
            bucket["kcal"].append(row["kcal"])
            bucket["protein"].append(row["protein_g"])
            bucket["carbs"].append(row["carbs_g"])
            bucket["fat"].append(row["fat_g"])
        if row["weight_kg"] is not None:
            bucket["weight"].append(row["weight_kg"])
        if row["water_ml"] is not None:
            bucket["water"].append(row["water_ml"])

    weekly_averages = []
    for wk, b in weeks.items():
        weekly_averages.append(
            {
                "week": wk,
                "days_logged": len(b["kcal"]),
                "avg_kcal": round(sum(b["kcal"]) / len(b["kcal"]), 0) if b["kcal"] else None,
                "avg_protein_g": round(sum(b["protein"]) / len(b["protein"]), 1) if b["protein"] else None,
                "avg_carbs_g": round(sum(b["carbs"]) / len(b["carbs"]), 1) if b["carbs"] else None,
                "avg_fat_g": round(sum(b["fat"]) / len(b["fat"]), 1) if b["fat"] else None,
                "avg_weight_kg": round(sum(b["weight"]) / len(b["weight"]), 2) if b["weight"] else None,
                "avg_water_ml": round(sum(b["water"]) / len(b["water"])) if b["water"] else None,
            }
        )

    goals = db.get(GoalSettings, 1)
    period_kcal = [r["kcal"] for r in daily_series if r["kcal"] is not None]
    period_prot = [r["protein_g"] for r in daily_series if r["protein_g"] is not None]
    period_carbs = [r["carbs_g"] for r in daily_series if r["carbs_g"] is not None]
    period_fat = [r["fat_g"] for r in daily_series if r["fat_g"] is not None]
    period_fiber = [r["fiber_g"] for r in daily_series if r["fiber_g"] is not None]
    period_sugar = [r["sugar_g"] for r in daily_series if r["sugar_g"] is not None]
    period_sodium = [r["sodium_mg"] for r in daily_series if r["sodium_mg"] is not None]
    period_weight = [r["weight_kg"] for r in daily_series if r["weight_kg"] is not None]
    period_water = [r["water_ml"] for r in daily_series if r["water_ml"] is not None]

    # Trend delta: compare latest logged weight in period vs earliest logged weight in period
    weight_delta = None
    if len(period_weight) >= 2:
        weight_delta = round(period_weight[-1] - period_weight[0], 2)

    return {
        "days": days,
        "daily": daily_series,
        "weekly": weekly_averages,
        "summary": {
            "avg_7d_kcal": round(sum(period_kcal) / len(period_kcal), 0) if period_kcal else None,
            "avg_7d_protein_g": round(sum(period_prot) / len(period_prot), 1) if period_prot else None,
            "avg_7d_carbs_g": round(sum(period_carbs) / len(period_carbs), 1) if period_carbs else None,
            "avg_7d_fat_g": round(sum(period_fat) / len(period_fat), 1) if period_fat else None,
            "avg_7d_fiber_g": round(sum(period_fiber) / len(period_fiber), 1) if period_fiber else None,
            "avg_7d_sugar_g": round(sum(period_sugar) / len(period_sugar), 1) if period_sugar else None,
            "avg_7d_sodium_mg": round(sum(period_sodium) / len(period_sodium), 0) if period_sodium else None,
            "avg_7d_weight_kg": round(sum(period_weight) / len(period_weight), 2) if period_weight else None,
            "weight_delta_7d_kg": weight_delta,
            "avg_7d_water_ml": round(sum(period_water) / len(period_water)) if period_water else None,
        },
        "goals": GoalSettingsSchema.model_validate(goals).model_dump() if goals else None,
        "energy_balance": _compute_energy_balance(nutrition_by_day, weight_by_day, end_date, days),
    }


def _decode_optional_image(image_base64: str | None) -> bytes | None:
    if not image_base64:
        return None
    raw_b64 = image_base64.split(",")[-1].strip()
    if not raw_b64:
        return None
    img_bytes = base64.b64decode(raw_b64)
    if len(img_bytes) < 100:
        raise ValueError("Image was too small or invalid")
    if len(img_bytes) > 6 * 1024 * 1024:
        raise ValueError("Image is too large (max 6 MB)")
    return img_bytes


# ---------- Gemini AI Parse ----------
@app.post("/api/parse-food", response_model=ParseFoodResponse)
def api_parse_food(payload: ParseFoodRequest, db: Session = Depends(get_db)):
    try:
        image_bytes = _decode_optional_image(payload.image_base64)
        if not payload.text.strip() and not image_bytes:
            raise HTTPException(status_code=400, detail="Provide text or an image")
        return parse_food_input(
            db,
            payload.text,
            default_meal_type=payload.default_meal_type,
            image_bytes=image_bytes,
            image_mime_type=payload.image_mime_type,
        )
    except HTTPException:
        raise
    except Exception as exc:
        LOG.exception("Gemini parse failed")
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/parse-audio", response_model=ParseFoodResponse)
def api_parse_audio(payload: ParseAudioRequest, db: Session = Depends(get_db)):
    try:
        raw_b64 = payload.audio_base64.split(",")[-1]
        audio_bytes = base64.b64decode(raw_b64)
        if len(audio_bytes) < 100:
            raise ValueError("Recording was too short")
        return parse_food_input(
            db,
            "",
            default_meal_type=payload.default_meal_type,
            audio_bytes=audio_bytes,
            audio_mime_type=payload.mime_type,
        )
    except Exception as exc:
        LOG.exception("Gemini audio parse failed")
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/transcribe-audio")
def api_transcribe_audio(payload: ParseAudioRequest, db: Session = Depends(get_db)):
    try:
        raw_b64 = payload.audio_base64.split(",")[-1]
        audio_bytes = base64.b64decode(raw_b64)
        if len(audio_bytes) < 100:
            raise ValueError("Recording was too short")
        transcript, model_used = transcribe_audio_input(
            db,
            audio_bytes=audio_bytes,
            audio_mime_type=payload.mime_type,
        )
        return {"text": transcript, "transcript": transcript, "model_used": model_used}
    except Exception as exc:
        LOG.exception("Gemini audio transcribe failed")
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/library/parse", response_model=ParseLibraryResponse)
def api_parse_library(payload: ParseLibraryRequest, db: Session = Depends(get_db)):
    try:
        image_bytes = _decode_optional_image(payload.image_base64)
        if not payload.text.strip() and not image_bytes:
            raise HTTPException(status_code=400, detail="Provide text or an image")
        return parse_library_input(
            db,
            payload.text,
            image_bytes=image_bytes,
            image_mime_type=payload.image_mime_type,
        )
    except HTTPException:
        raise
    except Exception as exc:
        LOG.exception("Gemini library parse failed")
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/coach/chat", response_model=CoachChatResponse)
def api_coach_chat(payload: CoachChatRequest, db: Session = Depends(get_db)):
    try:
        msgs = [{"role": m.role, "content": m.content} for m in payload.messages]
        return coach_chat(db, msgs, active_date=payload.active_date)
    except Exception as exc:
        LOG.exception("Coach chat failed")
        raise HTTPException(status_code=502, detail=str(exc))


def _parse_coach_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        return float(val)
    s = str(val).strip().replace(",", ".")
    if not s:
        return None
    m = re.search(r"-?\d+(?:\.\d+)?", s)
    return float(m.group(0)) if m else None


def _parse_coach_int(val: Any) -> int | None:
    num = _parse_coach_float(val)
    return int(round(num)) if num is not None else None


@app.post("/api/coach/apply", response_model=CoachApplyResponse)
def api_coach_apply(payload: CoachApplyRequest, db: Session = Depends(get_db)):
    action = payload.action
    p = action.params or {}
    atype = action.type

    if atype in {"create_food", "add_food"}:
        name = str(p.get("name") or p.get("food_name") or "").strip()[:160]
        if not name:
            raise HTTPException(status_code=400, detail="Missing food name")
        brand = str(p.get("brand") or "").strip()[:120]
        aliases = str(p.get("aliases") or "").strip()[:250]
        def_g = max(1.0, _parse_coach_float(p.get("default_serving_g")) or 100.0)
        def_label = str(p.get("default_serving_label") or f"{def_g:g} g").strip()[:80]
        kcal = max(0.0, _parse_coach_float(p.get("kcal_per_100g")) or 0.0)
        prot = max(0.0, _parse_coach_float(p.get("protein_per_100g")) or 0.0)
        carbs = max(0.0, _parse_coach_float(p.get("carbs_per_100g")) or 0.0)
        fat = max(0.0, _parse_coach_float(p.get("fat_per_100g")) or 0.0)
        fiber = max(0.0, _parse_coach_float(p.get("fiber_per_100g")) or 0.0)
        sugar = max(0.0, _parse_coach_float(p.get("sugar_per_100g")) or 0.0)
        sodium = max(0.0, _parse_coach_float(p.get("sodium_mg_per_100g")) or 0.0)
        cat = normalize_category(str(p.get("category") or "")) or infer_food_category(
            name, brand, aliases, kcal, prot, carbs, fat
        )

        existing = (
            db.query(Food)
            .filter(func.lower(Food.name) == name.lower(), func.lower(Food.brand) == brand.lower())
            .first()
        )
        if existing:
            food = existing
            created_new = False
            if kcal > 0 or prot > 0 or carbs > 0 or fat > 0:
                food.kcal_per_100g = round(kcal, 2)
                food.protein_per_100g = round(prot, 2)
                food.carbs_per_100g = round(carbs, 2)
                food.fat_per_100g = round(fat, 2)
                food.fiber_per_100g = round(fiber, 2)
                food.sugar_per_100g = round(sugar, 2)
                food.sodium_mg_per_100g = round(sodium, 2)
            if aliases:
                food.aliases = aliases
            if p.get("default_serving_g") is not None:
                food.default_serving_g = round(def_g, 2)
                food.default_serving_label = def_label
        else:
            food = Food(
                name=name,
                brand=brand,
                aliases=aliases,
                category=cat,
                default_serving_g=round(def_g, 2),
                default_serving_label=def_label,
                kcal_per_100g=round(kcal, 2),
                protein_per_100g=round(prot, 2),
                carbs_per_100g=round(carbs, 2),
                fat_per_100g=round(fat, 2),
                fiber_per_100g=round(fiber, 2),
                sugar_per_100g=round(sugar, 2),
                sodium_mg_per_100g=round(sodium, 2),
                is_favorite=False,
            )
            db.add(food)
            db.flush()
            created_new = True

        also_grams = _parse_coach_float(p.get("also_log_grams") if p.get("also_log_grams") is not None else p.get("grams"))
        logged_msg = ""
        if also_grams is not None and also_grams > 0:
            g = round(also_grams, 1)
            f = g / 100.0
            meal_type = str(p.get("meal_type") or "snack").lower().strip()
            if meal_type not in {"breakfast", "lunch", "dinner", "snack"}:
                meal_type = "snack"
            log_date = str(p.get("log_date") or payload.active_date).strip()
            entry = FoodLog(
                log_date=log_date,
                meal_type=meal_type,
                food_id=food.id,
                food_name=food.name,
                grams=g,
                kcal=round(food.kcal_per_100g * f, 1),
                protein_g=round(food.protein_per_100g * f, 1),
                carbs_g=round(food.carbs_per_100g * f, 1),
                fat_g=round(food.fat_per_100g * f, 1),
                fiber_g=round(food.fiber_per_100g * f, 1),
                sugar_g=round(food.sugar_per_100g * f, 1),
                sodium_mg=round(food.sodium_mg_per_100g * f, 1),
                source="coach",
                notes="",
            )
            food.use_count = (food.use_count or 0) + 1
            db.add(entry)
            logged_msg = f" & logged {g:g} g ({entry.kcal:.0f} kcal)"

        db.commit()
        verb = "Added" if created_new else "Updated"
        return CoachApplyResponse(
            message=f"{verb} '{food.name}'{logged_msg}",
            refresh=["day", "foods", "meals", "trends"],
        )

    if atype == "rename_food":
        fid = _parse_coach_int(p.get("food_id"))
        new_name = str(p.get("new_name") or "").strip()[:160]
        if not fid or not new_name:
            raise HTTPException(status_code=400, detail="Missing food_id or new_name")
        food = db.get(Food, fid)
        if not food:
            raise HTTPException(status_code=404, detail="Food not found")
        old_name = food.name
        food.name = new_name
        if "new_brand" in p and p.get("new_brand") is not None:
            food.brand = str(p.get("new_brand")).strip()[:120]
        updated_logs = 0
        if p.get("update_logs", True):
            logs = (
                db.query(FoodLog)
                .filter((FoodLog.food_id == food.id) | (func.lower(FoodLog.food_name) == old_name.lower()))
                .all()
            )
            for lg in logs:
                lg.food_name = new_name
                if lg.food_id is None:
                    lg.food_id = food.id
                updated_logs += 1
        db.commit()
        extra = f" (+ {updated_logs} log entries)" if updated_logs else ""
        return CoachApplyResponse(
            message=f"Renamed '{old_name}' → '{new_name}'{extra}",
            refresh=["day", "foods", "meals"],
        )

    if atype == "update_food":
        fid = _parse_coach_int(p.get("food_id"))
        food = db.get(Food, fid) if fid else None
        if not food and p.get("name"):
            food = db.query(Food).filter(func.lower(Food.name) == str(p["name"]).strip().lower()).first()
        if not food:
            raise HTTPException(status_code=404 if fid else 400, detail="Food not found" if fid else "Missing food_id")
        str_fields = {"name": 160, "brand": 120, "aliases": 250, "default_serving_label": 80}
        num_fields = {
            "default_serving_g",
            "kcal_per_100g",
            "protein_per_100g",
            "carbs_per_100g",
            "fat_per_100g",
            "fiber_per_100g",
            "sugar_per_100g",
            "sodium_mg_per_100g",
        }
        old_name = food.name
        for k, maxlen in str_fields.items():
            if k in p and p[k] is not None:
                val = str(p[k]).strip()[:maxlen]
                if k == "name" and not val:
                    continue
                setattr(food, k, val)
        macros_changed = False
        for k in num_fields:
            if k in p and p[k] is not None:
                parsed_num = _parse_coach_float(p[k])
                if parsed_num is None:
                    continue
                val = max(0.0, parsed_num)
                if k == "default_serving_g":
                    val = max(1.0, val)
                else:
                    macros_changed = True
                setattr(food, k, round(val, 2))
        if "category" in p and p["category"]:
            cat = normalize_category(str(p["category"]))
            if cat:
                food.category = cat
        if food.name != old_name:
            for lg in db.query(FoodLog).filter(FoodLog.food_id == food.id).all():
                lg.food_name = food.name
        if macros_changed and p.get("update_logs", True):
            for lg in (
                db.query(FoodLog)
                .filter(FoodLog.food_id == food.id, FoodLog.log_date == payload.active_date)
                .all()
            ):
                f = (lg.grams or 0.0) / 100.0
                lg.kcal = round(food.kcal_per_100g * f, 1)
                lg.protein_g = round(food.protein_per_100g * f, 1)
                lg.carbs_g = round(food.carbs_per_100g * f, 1)
                lg.fat_g = round(food.fat_per_100g * f, 1)
                lg.fiber_g = round(food.fiber_per_100g * f, 1)
                lg.sugar_g = round(food.sugar_per_100g * f, 1)
                lg.sodium_mg = round(food.sodium_mg_per_100g * f, 1)
        db.commit()
        return CoachApplyResponse(
            message=f"Updated '{food.name}'",
            refresh=["day", "foods", "meals", "trends"],
        )

    if atype == "update_log_grams":
        lid = _parse_coach_int(p.get("log_id"))
        grams_val = _parse_coach_float(p.get("grams"))
        if not lid or grams_val is None or grams_val <= 0:
            raise HTTPException(status_code=400, detail="Missing log_id or valid grams")
        log = db.get(FoodLog, lid)
        if not log:
            raise HTTPException(status_code=404, detail="Log entry not found")
        new_g = round(grams_val, 1)
        food = db.get(Food, log.food_id) if log.food_id else None
        if food:
            f = new_g / 100.0
            log.grams = new_g
            log.kcal = round(food.kcal_per_100g * f, 1)
            log.protein_g = round(food.protein_per_100g * f, 1)
            log.carbs_g = round(food.carbs_per_100g * f, 1)
            log.fat_g = round(food.fat_per_100g * f, 1)
            log.fiber_g = round(food.fiber_per_100g * f, 1)
            log.sugar_g = round(food.sugar_per_100g * f, 1)
            log.sodium_mg = round(food.sodium_mg_per_100g * f, 1)
        elif log.grams and log.grams > 0:
            ratio = new_g / log.grams
            log.grams = new_g
            log.kcal = round(log.kcal * ratio, 1)
            log.protein_g = round(log.protein_g * ratio, 1)
            log.carbs_g = round(log.carbs_g * ratio, 1)
            log.fat_g = round(log.fat_g * ratio, 1)
            log.fiber_g = round(log.fiber_g * ratio, 1)
            log.sugar_g = round(log.sugar_g * ratio, 1)
            log.sodium_mg = round(log.sodium_mg * ratio, 1)
        else:
            log.grams = new_g
        db.commit()
        return CoachApplyResponse(
            message=f"Updated {log.food_name} to {new_g:g} g ({log.kcal:.0f} kcal)",
            refresh=["day", "trends"],
        )

    if atype == "delete_log":
        lid = _parse_coach_int(p.get("log_id"))
        if not lid:
            raise HTTPException(status_code=400, detail="Missing log_id")
        log = db.get(FoodLog, lid)
        if not log:
            raise HTTPException(status_code=404, detail="Log entry not found")
        fname = log.food_name
        db.delete(log)
        db.commit()
        return CoachApplyResponse(
            message=f"Deleted '{fname}'",
            refresh=["day", "trends"],
        )

    if atype == "log_food":
        fid = _parse_coach_int(p.get("food_id"))
        grams_val = _parse_coach_float(p.get("grams"))
        log_date = str(p.get("log_date") or payload.active_date).strip()
        meal_type = str(p.get("meal_type") or "snack").lower().strip()
        if meal_type not in {"breakfast", "lunch", "dinner", "snack"}:
            meal_type = "snack"
        if grams_val is None or grams_val <= 0:
            raise HTTPException(status_code=400, detail="Missing valid grams")
        food = db.get(Food, fid) if fid else None
        if not food and (p.get("food_name") or p.get("name")):
            lookup_name = str(p.get("food_name") or p.get("name")).strip().lower()
            food = db.query(Food).filter(func.lower(Food.name) == lookup_name).first()
        g = round(grams_val, 1)
        f = g / 100.0
        if food:
            entry = FoodLog(
                log_date=log_date,
                meal_type=meal_type,
                food_id=food.id,
                food_name=food.name,
                grams=g,
                kcal=round(food.kcal_per_100g * f, 1),
                protein_g=round(food.protein_per_100g * f, 1),
                carbs_g=round(food.carbs_per_100g * f, 1),
                fat_g=round(food.fat_per_100g * f, 1),
                fiber_g=round(food.fiber_per_100g * f, 1),
                sugar_g=round(food.sugar_per_100g * f, 1),
                sodium_mg=round(food.sodium_mg_per_100g * f, 1),
                source="coach",
                notes="",
            )
            food.use_count = (food.use_count or 0) + 1
            msg_name = food.name
        else:
            fname = str(p.get("food_name") or p.get("name") or "").strip()[:160]
            if not fname:
                raise HTTPException(status_code=404 if fid else 400, detail="Food not found" if fid else "Missing food_id or food_name")
            entry = FoodLog(
                log_date=log_date,
                meal_type=meal_type,
                food_id=None,
                food_name=fname,
                grams=g,
                kcal=round(max(0.0, _parse_coach_float(p.get("kcal_per_100g")) or 0.0) * f, 1),
                protein_g=round(max(0.0, _parse_coach_float(p.get("protein_per_100g")) or 0.0) * f, 1),
                carbs_g=round(max(0.0, _parse_coach_float(p.get("carbs_per_100g")) or 0.0) * f, 1),
                fat_g=round(max(0.0, _parse_coach_float(p.get("fat_per_100g")) or 0.0) * f, 1),
                fiber_g=round(max(0.0, _parse_coach_float(p.get("fiber_per_100g")) or 0.0) * f, 1),
                sugar_g=round(max(0.0, _parse_coach_float(p.get("sugar_per_100g")) or 0.0) * f, 1),
                sodium_mg=round(max(0.0, _parse_coach_float(p.get("sodium_mg_per_100g")) or 0.0) * f, 1),
                source="coach",
                notes="",
            )
            msg_name = fname
        db.add(entry)
        db.commit()
        return CoachApplyResponse(
            message=f"Logged {msg_name} ({g:g} g · {entry.kcal:.0f} kcal)",
            refresh=["day", "trends"],
        )

    if atype == "update_goals":
        goals = db.get(GoalSettings, 1)
        if not goals:
            raise HTTPException(status_code=404, detail="Goals not initialized")
        allowed = {
            "kcal_target",
            "protein_g_target",
            "carbs_g_target",
            "fat_g_target",
            "fiber_g_target",
            "sugar_g_target",
            "sodium_mg_target",
            "water_ml_target",
        }
        changed = []
        for k in allowed:
            if k in p and p[k] is not None:
                parsed_val = _parse_coach_float(p[k])
                if parsed_val is None:
                    continue
                val = int(round(parsed_val)) if k == "water_ml_target" else round(parsed_val, 1)
                if val > 0:
                    setattr(goals, k, val)
                    changed.append(k)
        if not changed:
            raise HTTPException(status_code=400, detail="No valid goal fields provided")
        db.commit()
        return CoachApplyResponse(
            message="Goals updated",
            refresh=["day", "goals", "trends"],
        )

    raise HTTPException(status_code=400, detail=f"Unsupported action type: {atype}")


# ---------- Static Frontend (PWA) ----------
STATIC_DIR = BASE_DIR / "static"
STATIC_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def serve_index():
    return FileResponse(str(STATIC_DIR / "index.html"))


@app.get("/manifest.json")
def serve_manifest():
    return FileResponse(str(STATIC_DIR / "manifest.json"))


@app.get("/sw.js")
def serve_sw():
    return FileResponse(str(STATIC_DIR / "sw.js"), media_type="application/javascript")
