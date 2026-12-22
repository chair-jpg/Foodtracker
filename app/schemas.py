from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

MealType = Literal["breakfast", "lunch", "dinner", "snack"]


# ---------- Foods ----------
class FoodBase(BaseModel):
    name: str = Field(..., min_length=1, max_length=160)
    brand: str = Field(default="", max_length=120)
    aliases: str = Field(default="", max_length=250)
    category: str = Field(default="", max_length=40)
    default_serving_g: float = Field(default=100.0, gt=0)
    default_serving_label: str = Field(default="100 g", max_length=80)
    kcal_per_100g: float = Field(..., ge=0)
    protein_per_100g: float = Field(..., ge=0)
    carbs_per_100g: float = Field(..., ge=0)
    fat_per_100g: float = Field(..., ge=0)
    fiber_per_100g: float = Field(default=0.0, ge=0)
    sugar_per_100g: float = Field(default=0.0, ge=0)
    sodium_mg_per_100g: float = Field(default=0.0, ge=0)
    is_favorite: bool = False


class FoodCreate(FoodBase):
    pass


class FoodUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=160)
    brand: str | None = Field(default=None, max_length=120)
    aliases: str | None = Field(default=None, max_length=250)
    category: str | None = Field(default=None, max_length=40)
    default_serving_g: float | None = Field(default=None, gt=0)
    default_serving_label: str | None = Field(default=None, max_length=80)
    kcal_per_100g: float | None = Field(default=None, ge=0)
    protein_per_100g: float | None = Field(default=None, ge=0)
    carbs_per_100g: float | None = Field(default=None, ge=0)
    fat_per_100g: float | None = Field(default=None, ge=0)
    fiber_per_100g: float | None = Field(default=None, ge=0)
    sugar_per_100g: float | None = Field(default=None, ge=0)
    sodium_mg_per_100g: float | None = Field(default=None, ge=0)
    is_favorite: bool | None = None


class FoodOut(FoodBase):
    model_config = ConfigDict(from_attributes=True)
    id: int
    use_count: int
    created_at: datetime


# ---------- Meal Templates ----------
class MealTemplateItemIn(BaseModel):
    food_id: int
    grams: float = Field(..., gt=0)


class MealTemplateCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=160)
    notes: str = Field(default="", max_length=300)
    items: list[MealTemplateItemIn] = Field(..., min_length=1)


class MealTemplateItemOut(BaseModel):
    id: int
    food_id: int
    food_name: str
    grams: float
    kcal: float
    protein_g: float
    carbs_g: float
    fat_g: float


class MealTemplateOut(BaseModel):
    id: int
    name: str
    notes: str
    total_grams: float
    total_kcal: float
    total_protein_g: float
    total_carbs_g: float
    total_fat_g: float
    items: list[MealTemplateItemOut]


class LogMealTemplateRequest(BaseModel):
    log_date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    meal_type: MealType = "snack"
    multiplier: float = Field(default=1.0, gt=0)


# ---------- Food Logs ----------
class FoodLogCreate(BaseModel):
    log_date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    meal_type: MealType = "snack"
    food_id: int | None = None
    food_name: str | None = Field(default=None, max_length=180)
    grams: float = Field(default=0.0, ge=0)
    # Optional overrides; if food_id is provided and macros omitted, auto-computed from Food
    kcal: float | None = Field(default=None, ge=0)
    protein_g: float | None = Field(default=None, ge=0)
    carbs_g: float | None = Field(default=None, ge=0)
    fat_g: float | None = Field(default=None, ge=0)
    fiber_g: float | None = Field(default=None, ge=0)
    sugar_g: float | None = Field(default=None, ge=0)
    sodium_mg: float | None = Field(default=None, ge=0)
    source: str = Field(default="manual", max_length=30)
    notes: str = Field(default="", max_length=300)


class FoodLogBatchCreate(BaseModel):
    items: list[FoodLogCreate] = Field(..., min_length=1)


class FoodLogUpdate(BaseModel):
    meal_type: MealType | None = None
    grams: float | None = Field(default=None, gt=0)
    kcal: float | None = Field(default=None, ge=0)
    protein_g: float | None = Field(default=None, ge=0)
    carbs_g: float | None = Field(default=None, ge=0)
    fat_g: float | None = Field(default=None, ge=0)
    fiber_g: float | None = Field(default=None, ge=0)
    sugar_g: float | None = Field(default=None, ge=0)
    sodium_mg: float | None = Field(default=None, ge=0)
    notes: str | None = Field(default=None, max_length=300)


class FoodLogOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    log_date: str
    meal_type: str
    food_id: int | None
    food_name: str
    grams: float
    kcal: float
    protein_g: float
    carbs_g: float
    fat_g: float
    fiber_g: float
    sugar_g: float
    sodium_mg: float
    source: str
    notes: str
    created_at: datetime


# ---------- Water & Weight ----------
class WaterLogCreate(BaseModel):
    log_date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    amount_ml: int = Field(..., ge=-5000, le=5000)


class WeightLogUpsert(BaseModel):
    log_date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    weight_kg: float = Field(..., gt=20, lt=350)
    notes: str = Field(default="", max_length=250)


class WeightLogOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    log_date: str
    weight_kg: float
    notes: str
    created_at: datetime


# ---------- Goals ----------
class GoalSettingsSchema(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    kcal_target: float = Field(..., ge=500, le=10000)
    protein_g_target: float = Field(..., ge=0, le=600)
    carbs_g_target: float = Field(..., ge=0, le=1200)
    fat_g_target: float = Field(..., ge=0, le=400)
    fiber_g_target: float = Field(..., ge=0, le=200)
    sugar_g_target: float = Field(..., ge=0, le=400)
    sodium_mg_target: float = Field(..., ge=0, le=15000)
    water_ml_target: int = Field(..., ge=500, le=10000)
    goal_weight_kg: float | None = Field(default=None, gt=20, lt=350)


# ---------- Gemini Parse & Autofill ----------
class ParseFoodRequest(BaseModel):
    text: str = Field(default="", max_length=2000)
    default_meal_type: MealType = "snack"
    log_date: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")
    image_base64: str | None = None
    image_mime_type: str = Field(default="image/jpeg", max_length=80)


class ParseAudioRequest(BaseModel):
    audio_base64: str = Field(..., min_length=10)
    mime_type: str = Field(default="audio/webm", max_length=80)
    default_meal_type: MealType = "snack"
    log_date: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")


class ParsedFoodItem(BaseModel):
    food_id: int | None = None
    food_name: str
    grams: float
    meal_type: MealType = "snack"
    kcal: float
    protein_g: float
    carbs_g: float
    fat_g: float
    fiber_g: float = 0.0
    sugar_g: float = 0.0
    sodium_mg: float = 0.0
    kcal_per_100g: float
    protein_per_100g: float
    carbs_per_100g: float
    fat_per_100g: float
    fiber_per_100g: float = 0.0
    sugar_per_100g: float = 0.0
    sodium_mg_per_100g: float = 0.0
    source: Literal["ai_matched", "ai_estimate"] = "ai_estimate"
    matched_library_name: str | None = None
    confidence: str = "medium"
    notes: str = ""


class ParseFoodResponse(BaseModel):
    items: list[ParsedFoodItem]
    water_ml: int = 0
    weight_kg: float | None = None
    transcript: str = ""
    reply: str = ""
    model_used: str = ""


class AutofillFoodRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=200)


class ParseLibraryRequest(BaseModel):
    text: str = Field(default="", max_length=2000)
    image_base64: str | None = None
    image_mime_type: str = Field(default="image/jpeg", max_length=80)


class ParsedMealIngredient(BaseModel):
    food_id: int | None = None
    food_name: str
    grams: float
    kcal: float
    protein_g: float
    is_new: bool = False
    kcal_per_100g: float = 0.0
    protein_per_100g: float = 0.0
    carbs_per_100g: float = 0.0
    fat_per_100g: float = 0.0
    fiber_per_100g: float = 0.0
    sugar_per_100g: float = 0.0
    sodium_mg_per_100g: float = 0.0


class ParseLibraryResponse(BaseModel):
    kind: Literal["food", "meal"]
    food: FoodCreate | None = None
    meal_name: str | None = None
    meal_items: list[ParsedMealIngredient] = []
    unmatched_ingredients: list[str] = []
    reply: str = ""
    model_used: str = ""


class LoginRequest(BaseModel):
    password: str


# ---------- Nutrition Coach Chat ----------
CoachActionType = Literal[
    "create_food",
    "add_food",
    "rename_food",
    "update_food",
    "update_log_grams",
    "delete_log",
    "log_food",
    "update_goals",
]


class CoachMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(..., min_length=1, max_length=4000)


class CoachAction(BaseModel):
    type: CoachActionType
    summary: str = Field(..., min_length=1, max_length=300)
    params: dict = Field(default_factory=dict)


class CoachChatRequest(BaseModel):
    messages: list[CoachMessage] = Field(..., min_length=1, max_length=20)
    active_date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")


class CoachChatResponse(BaseModel):
    reply: str
    actions: list[CoachAction] = []
    model_used: str = ""


class CoachApplyRequest(BaseModel):
    action: CoachAction
    active_date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")


class CoachApplyResponse(BaseModel):
    ok: bool = True
    message: str
    refresh: list[str] = []
