from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Food(Base):
    __tablename__ = "foods"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    name: Mapped[str] = mapped_column(String(160), nullable=False, index=True)
    brand: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    aliases: Mapped[str] = mapped_column(String(250), default="", nullable=False)
    category: Mapped[str] = mapped_column(String(40), default="", nullable=False)
    default_serving_g: Mapped[float] = mapped_column(Float, default=100.0, nullable=False)
    default_serving_label: Mapped[str] = mapped_column(String(80), default="100 g", nullable=False)

    # European/German standard: nutrition values per 100 g
    kcal_per_100g: Mapped[float] = mapped_column(Float, nullable=False)
    protein_per_100g: Mapped[float] = mapped_column(Float, nullable=False)
    carbs_per_100g: Mapped[float] = mapped_column(Float, nullable=False)
    fat_per_100g: Mapped[float] = mapped_column(Float, nullable=False)
    fiber_per_100g: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    sugar_per_100g: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    sodium_mg_per_100g: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)

    is_favorite: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    use_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class MealTemplate(Base):
    __tablename__ = "meal_templates"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    name: Mapped[str] = mapped_column(String(160), nullable=False, index=True)
    notes: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    items: Mapped[list["MealTemplateItem"]] = relationship(
        "MealTemplateItem",
        back_populates="template",
        cascade="all, delete-orphan",
        lazy="selectin",
    )


class MealTemplateItem(Base):
    __tablename__ = "meal_template_items"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    template_id: Mapped[int] = mapped_column(Integer, ForeignKey("meal_templates.id", ondelete="CASCADE"), nullable=False)
    food_id: Mapped[int] = mapped_column(Integer, ForeignKey("foods.id", ondelete="CASCADE"), nullable=False)
    grams: Mapped[float] = mapped_column(Float, nullable=False)

    template: Mapped["MealTemplate"] = relationship("MealTemplate", back_populates="items")
    food: Mapped["Food"] = relationship("Food", lazy="joined")


class FoodLog(Base):
    __tablename__ = "food_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    log_date: Mapped[str] = mapped_column(String(10), nullable=False, index=True)  # YYYY-MM-DD
    meal_type: Mapped[str] = mapped_column(String(20), default="snack", nullable=False)
    food_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("foods.id", ondelete="SET NULL"), nullable=True)
    food_name: Mapped[str] = mapped_column(String(180), nullable=False)
    grams: Mapped[float] = mapped_column(Float, nullable=False)

    kcal: Mapped[float] = mapped_column(Float, nullable=False)
    protein_g: Mapped[float] = mapped_column(Float, nullable=False)
    carbs_g: Mapped[float] = mapped_column(Float, nullable=False)
    fat_g: Mapped[float] = mapped_column(Float, nullable=False)
    fiber_g: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    sugar_g: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    sodium_mg: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)

    source: Mapped[str] = mapped_column(String(30), default="manual", nullable=False)
    notes: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class WaterLog(Base):
    __tablename__ = "water_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    log_date: Mapped[str] = mapped_column(String(10), nullable=False, index=True)
    amount_ml: Mapped[int] = mapped_column(Integer, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class WeightLog(Base):
    __tablename__ = "weight_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    log_date: Mapped[str] = mapped_column(String(10), nullable=False, unique=True, index=True)
    weight_kg: Mapped[float] = mapped_column(Float, nullable=False)
    notes: Mapped[str] = mapped_column(String(250), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class GoalSettings(Base):
    __tablename__ = "goal_settings"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=1)
    kcal_target: Mapped[float] = mapped_column(Float, default=2200.0, nullable=False)
    protein_g_target: Mapped[float] = mapped_column(Float, default=160.0, nullable=False)
    carbs_g_target: Mapped[float] = mapped_column(Float, default=220.0, nullable=False)
    fat_g_target: Mapped[float] = mapped_column(Float, default=70.0, nullable=False)
    fiber_g_target: Mapped[float] = mapped_column(Float, default=30.0, nullable=False)
    sugar_g_target: Mapped[float] = mapped_column(Float, default=50.0, nullable=False)
    sodium_mg_target: Mapped[float] = mapped_column(Float, default=2300.0, nullable=False)
    water_ml_target: Mapped[int] = mapped_column(Integer, default=2500, nullable=False)
    goal_weight_kg: Mapped[float | None] = mapped_column(Float, nullable=True)


class AppState(Base):
    __tablename__ = "app_state"

    key: Mapped[str] = mapped_column(String(100), primary_key=True)
    value: Mapped[str] = mapped_column(Text, default="", nullable=False)
