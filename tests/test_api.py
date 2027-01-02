from __future__ import annotations

from datetime import date, timedelta
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.database import Base, get_db
from app.main import app
from app.seed import ensure_defaults


@pytest.fixture()
def client():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    TestingSession = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    Base.metadata.create_all(bind=engine)
    db = TestingSession()
    ensure_defaults(db)
    db.close()

    def override_get_db():
        s = TestingSession()
        try:
            yield s
        finally:
            s.close()

    app.dependency_overrides[get_db] = override_get_db
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()


def test_health_and_starter_foods(client: TestClient):
    r = client.get("/api/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"

    foods = client.get("/api/foods").json()
    assert len(foods) >= 8
    assert any("Skyr" in f["name"] for f in foods)


def test_food_crud_and_logging_scaling(client: TestClient):
    created = client.post(
        "/api/foods",
        json={
            "name": "Test Magerquark",
            "brand": "Aldi",
            "aliases": "my quark",
            "default_serving_g": 250,
            "default_serving_label": "250 g",
            "kcal_per_100g": 68,
            "protein_per_100g": 12,
            "carbs_per_100g": 4,
            "fat_per_100g": 0.3,
            "fiber_per_100g": 0,
            "sugar_per_100g": 4,
            "sodium_mg_per_100g": 40,
            "is_favorite": True,
        },
    )
    assert created.status_code == 201
    fid = created.json()["id"]

    today = date.today().isoformat()
    log = client.post(
        "/api/logs",
        json={"log_date": today, "meal_type": "breakfast", "food_id": fid, "grams": 250},
    )
    assert log.status_code == 201
    log_data = log.json()
    assert log_data["kcal"] == 170.0
    assert log_data["protein_g"] == 30.0
    assert log_data["source"] == "library"

    # Edit grams to 500g -> macros should double automatically
    upd = client.put(f"/api/logs/{log_data['id']}", json={"grams": 500})
    assert upd.status_code == 200
    assert upd.json()["kcal"] == 340.0
    assert upd.json()["protein_g"] == 60.0

    # Water + Day summary
    w = client.post("/api/water", json={"log_date": today, "amount_ml": 500})
    assert w.status_code == 200
    assert w.json()["water_ml"] == 500

    day = client.get(f"/api/day/{today}").json()
    assert day["totals"]["kcal"] == 340.0
    assert day["water_ml"] == 500


def test_meal_template_and_analytics(client: TestClient):
    foods = client.get("/api/foods").json()
    f1, f2 = foods[0], foods[1]

    meal = client.post(
        "/api/meals",
        json={
            "name": "Morning Bowl",
            "items": [
                {"food_id": f1["id"], "grams": 200},
                {"food_id": f2["id"], "grams": 50},
            ],
        },
    )
    assert meal.status_code == 201
    mid = meal.json()["id"]

    today = date.today()
    for offset in range(3):
        d = (today - timedelta(days=offset)).isoformat()
        res = client.post(f"/api/meals/{mid}/log", json={"log_date": d, "meal_type": "breakfast"})
        assert res.status_code == 200
        w_res = client.post("/api/weights", json={"log_date": d, "weight_kg": 80.0 - offset * 0.01})
        assert w_res.status_code == 200
        wa_res = client.post("/api/water", json={"log_date": d, "amount_ml": 2000 + offset * 250})
        assert wa_res.status_code == 200

    analytics = client.get("/api/analytics?days=14").json()
    assert len(analytics["daily"]) == 14
    dates = [r["date"] for r in analytics["daily"]]
    assert today.isoformat() not in dates
    assert dates[-1] == (today - timedelta(days=1)).isoformat()
    assert analytics["summary"]["avg_7d_kcal"] > 0
    assert analytics["summary"]["avg_7d_carbs_g"] is not None
    assert analytics["summary"]["avg_7d_fat_g"] is not None
    assert analytics["summary"]["avg_7d_fiber_g"] is not None
    assert analytics["summary"]["avg_7d_sugar_g"] is not None
    assert analytics["summary"]["avg_7d_sodium_mg"] is not None
    assert analytics["summary"]["avg_7d_weight_kg"] is not None
    assert analytics["summary"]["avg_7d_water_ml"] == 2375
    assert analytics["energy_balance"]["sufficient_data"] is False

    # Log 6 more historical days (total 8 past days) so energy_balance has enough span & weigh-ins
    for offset in range(3, 9):
        d = (today - timedelta(days=offset)).isoformat()
        client.post(f"/api/meals/{mid}/log", json={"log_date": d, "meal_type": "breakfast"})
        client.post("/api/weights", json={"log_date": d, "weight_kg": 80.0 - offset * 0.01})

    analytics_full = client.get("/api/analytics?days=14").json()
    eb = analytics_full["energy_balance"]
    assert eb["sufficient_data"] is True
    assert eb["estimated_tdee_kcal"] > 0
    assert eb["monthly_rate_kg"] > 0
    assert eb["target_gain_0_5_kcal"] > eb["target_maintain_kcal"]
    assert eb["target_gain_1_0_kcal"] > eb["target_gain_0_5_kcal"]


def test_gemini_parser_uses_exact_library_macros(client: TestClient):
    foods = client.get("/api/foods").json()
    skyr = next(f for f in foods if "Skyr" in f["name"])

    fake_gemini_payload = {
        "items": [
            {
                "food_id": skyr["id"],
                "food_name": "Skyr",
                "grams": 200,
                "meal_type": "breakfast",
                # Deliberately wrong per-100g from AI to verify server overrides with exact DB values
                "kcal_per_100g": 999,
                "protein_per_100g": 99,
                "carbs_per_100g": 99,
                "fat_per_100g": 99,
                "confidence": "high",
                "notes": "matched skyr",
            },
            {
                "food_id": None,
                "food_name": "Brezel",
                "grams": 85,
                "meal_type": "breakfast",
                "kcal_per_100g": 270,
                "protein_per_100g": 9.0,
                "carbs_per_100g": 52.0,
                "fat_per_100g": 2.5,
                "fiber_per_100g": 3.0,
                "sugar_per_100g": 2.0,
                "sodium_mg_per_100g": 700.0,
                "confidence": "medium",
                "notes": "1 Laugenbrezel",
            },
        ],
        "water_ml": 500,
        "reply": "Parsed Skyr and a pretzel plus 500 ml water.",
    }

    with patch("app.gemini_service.settings.GEMINI_API_KEY", "test-key"), patch(
        "app.gemini_service.generate_json_with_fallback",
        return_value=(fake_gemini_payload, "gemini-2.5-flash-lite"),
    ):
        res = client.post(
            "/api/parse-food",
            json={"text": "200g Skyr, eine Brezel und 500ml Wasser", "default_meal_type": "breakfast"},
        )
        assert res.status_code == 200
        body = res.json()
        assert body["water_ml"] == 500
        assert body["model_used"] == "gemini-2.5-flash-lite"
        assert len(body["items"]) == 2

        item_skyr = body["items"][0]
        assert item_skyr["source"] == "ai_matched"
        assert item_skyr["kcal"] == round(skyr["kcal_per_100g"] * 2.0, 1)
        assert item_skyr["protein_g"] == round(skyr["protein_per_100g"] * 2.0, 1)

        item_brezel = body["items"][1]
        assert item_brezel["source"] == "ai_estimate"
        assert item_brezel["kcal"] == round(270 * 0.85, 1)


def test_quick_empty_entry_and_smart_quick_add(client: TestClient):
    today = date.today().isoformat()
    res = client.post(
        "/api/logs",
        json={
            "log_date": today,
            "meal_type": "snack",
            "grams": 0,
            "kcal": 450,
            "protein_g": 35,
            "source": "quick_entry",
        },
    )
    assert res.status_code == 201
    data = res.json()
    assert data["food_name"] == "Quick entry"
    assert data["grams"] == 0.0
    assert data["kcal"] == 450.0
    assert data["protein_g"] == 35.0


def test_transcribe_audio_returns_text_and_transcript_with_minimal_thinking(client: TestClient):
    import base64

    fake_audio = base64.b64encode(b"0" * 300).decode("ascii")
    with patch("app.gemini_service.settings.GEMINI_API_KEY", "test-key"), patch(
        "app.gemini_service.generate_json_with_fallback",
        return_value=({"text": "250g Skyr und eine Banane"}, "gemini-3.1-flash-lite"),
    ) as mock_gen:
        res = client.post(
            "/api/transcribe-audio",
            json={"audio_base64": f"data:audio/webm;base64,{fake_audio}", "mime_type": "audio/webm"},
        )
        assert res.status_code == 200
        body = res.json()
        assert body["text"] == "250g Skyr und eine Banane"
        assert body["transcript"] == "250g Skyr und eine Banane"
        assert body["model_used"] == "gemini-3.1-flash-lite"
        _, kwargs = mock_gen.call_args
        assert kwargs["thinking_level"] == "minimal"
        assert kwargs["require_audio"] is True


def test_parse_food_handles_compact_library_match_without_per_100g(client: TestClient):
    foods = client.get("/api/foods").json()
    skyr = next(f for f in foods if "Skyr" in f["name"])

    compact_payload = {
        "items": [
            {
                "food_id": skyr["id"],
                "food_name": "Skyr",
                "grams": 150,
                "meal_type": "breakfast",
                "notes": "",
            }
        ],
        "water_ml": 0,
        "weight_kg": None,
    }

    with patch("app.gemini_service.settings.GEMINI_API_KEY", "test-key"), patch(
        "app.gemini_service.generate_json_with_fallback",
        return_value=(compact_payload, "gemini-3.1-flash-lite"),
    ):
        res = client.post("/api/parse-food", json={"text": "150g Skyr", "default_meal_type": "breakfast"})
        assert res.status_code == 200
        body = res.json()
        assert len(body["items"]) == 1
        item = body["items"][0]
        assert item["source"] == "ai_matched"
        assert item["kcal"] == round(skyr["kcal_per_100g"] * 1.5, 1)
        assert item["protein_g"] == round(skyr["protein_per_100g"] * 1.5, 1)


def test_food_library_alphabetical_and_duplicate_protection(client: TestClient):
    # Adding a duplicate Sojasauce (same name, generic/empty brand) updates existing instead of duplicating
    before = [f for f in client.get("/api/foods").json() if f["name"].lower() == "sojasauce"]
    assert len(before) == 1
    orig_id = before[0]["id"]

    res = client.post(
        "/api/foods",
        json={
            "name": "Sojasauce",
            "brand": "",
            "kcal_per_100g": 60,
            "protein_per_100g": 8.5,
            "carbs_per_100g": 5.0,
            "fat_per_100g": 0.0,
        },
    )
    assert res.status_code == 201
    assert res.json()["id"] == orig_id

    # Same name with a distinct specific brand (after setting first to Kikkoman) keeps both, sorted A-Z
    client.put(f"/api/foods/{orig_id}", json={"brand": "Kikkoman"})
    res2 = client.post(
        "/api/foods",
        json={
            "name": "Sojasauce",
            "brand": "Spar",
            "kcal_per_100g": 55,
            "protein_per_100g": 7.0,
            "carbs_per_100g": 5.0,
            "fat_per_100g": 0.0,
        },
    )
    assert res2.status_code == 201
    assert res2.json()["id"] != orig_id

    all_foods = client.get("/api/foods").json()
    names_lower = [f["name"].lower() for f in all_foods]
    assert names_lower == sorted(names_lower)
    soy_items = [f for f in all_foods if f["name"].lower() == "sojasauce"]
    assert [f["brand"] for f in soy_items] == ["Kikkoman", "Spar"]


def test_parse_food_and_library_accept_image_payload(client: TestClient):
    import base64

    fake_img = base64.b64encode(b"\xff\xd8\xff" + b"0" * 300).decode("ascii")

    # Empty text AND no image -> 400
    bad = client.post("/api/parse-food", json={"text": "   "})
    assert bad.status_code == 400

    # Photo-only meal parse on Today
    fake_meal = {
        "items": [
            {
                "food_id": None,
                "food_name": "Wiener Schnitzel mit Reis",
                "grams": 320,
                "meal_type": "dinner",
                "kcal_per_100g": 210,
                "protein_per_100g": 12.0,
                "carbs_per_100g": 22.0,
                "fat_per_100g": 8.0,
                "notes": "restaurant plate",
            }
        ],
        "water_ml": 0,
        "weight_kg": None,
    }
    with patch("app.gemini_service.settings.GEMINI_API_KEY", "test-key"), patch(
        "app.gemini_service.generate_json_with_fallback",
        return_value=(fake_meal, "gemini-3.1-flash-lite"),
    ) as mock_gen:
        res = client.post(
            "/api/parse-food",
            json={
                "text": "nur die Hälfte vom Reis gegessen",
                "image_base64": f"data:image/jpeg;base64,{fake_img}",
                "image_mime_type": "image/jpeg",
            },
        )
        assert res.status_code == 200
        body = res.json()
        assert len(body["items"]) == 1
        assert body["items"][0]["food_name"] == "Wiener Schnitzel mit Reis"
        contents_arg = mock_gen.call_args[0][0]
        assert isinstance(contents_arg, list) and len(contents_arg) == 2

    # Nutrition label photo on Foods tab
    fake_lib = {
        "kind": "food",
        "food": {
            "name": "Spar Vollkorn Penne",
            "brand": "Spar",
            "aliases": "vollkorn penne",
            "category": "grains",
            "default_serving_g": 100,
            "default_serving_label": "100 g",
            "kcal_per_100g": 350,
            "protein_per_100g": 13,
            "carbs_per_100g": 66,
            "fat_per_100g": 2.2,
            "fiber_per_100g": 8.0,
            "sugar_per_100g": 3.0,
            "sodium_mg_per_100g": 0,
        },
        "reply": "Extracted from nutrition label.",
    }
    with patch("app.gemini_service.settings.GEMINI_API_KEY", "test-key"), patch(
        "app.gemini_service.generate_json_with_fallback",
        return_value=(fake_lib, "gemini-3.1-flash-lite"),
    ):
        res_lib = client.post(
            "/api/library/parse",
            json={
                "text": "",
                "image_base64": f"data:image/jpeg;base64,{fake_img}",
                "image_mime_type": "image/jpeg",
            },
        )
        assert res_lib.status_code == 200
        assert res_lib.json()["kind"] == "food"
        assert res_lib.json()["food"]["brand"] == "Spar"


def test_coach_chat_and_apply_actions(client: TestClient):
    # Create a food and log it on 2026-12-17
    f_res = client.post(
        "/api/foods",
        json={
            "name": "S-Budget Cashew",
            "brand": "S-Budget",
            "kcal_per_100g": 500,
            "protein_per_100g": 15,
            "carbs_per_100g": 30,
            "fat_per_100g": 35,
        },
    )
    assert f_res.status_code == 201
    fid = f_res.json()["id"]

    l_res = client.post(
        "/api/logs",
        json={"log_date": "2026-12-17", "meal_type": "snack", "food_id": fid, "grams": 30},
    )
    assert l_res.status_code == 201
    lid = l_res.json()["id"]

    fake_coach = {
        "reply": "Ich kann 'S-Budget Cashew' zu 'Cashew Mix' umbenennen. Bitte unten bestätigen.",
        "actions": [
            {
                "type": "rename_food",
                "summary": "S-Budget Cashew → Cashew Mix umbenennen",
                "params": {"food_id": fid, "new_name": "Cashew Mix", "update_logs": True},
            }
        ],
    }
    with patch("app.gemini_service.settings.GEMINI_API_KEY", "test-key"), patch(
        "app.gemini_service.generate_json_with_fallback",
        autospec=True,
        return_value=(fake_coach, "gemini-3.1-flash-lite"),
    ):
        chat_res = client.post(
            "/api/coach/chat",
            json={
                "messages": [{"role": "user", "content": "Bessere S-Budget Cashew zu Cashew Mix aus"}],
                "active_date": "2026-12-17",
            },
        )
        assert chat_res.status_code == 200
        body = chat_res.json()
        assert len(body["actions"]) == 1
        assert body["actions"][0]["type"] == "rename_food"

    # Apply rename_food -> updates both Food and FoodLog
    apply_res = client.post(
        "/api/coach/apply",
        json={"action": body["actions"][0], "active_date": "2026-12-17"},
    )
    assert apply_res.status_code == 200
    assert "Cashew Mix" in apply_res.json()["message"]

    day = client.get("/api/day/2026-12-17").json()
    assert any(lg["id"] == lid and lg["food_name"] == "Cashew Mix" for lg in day["logs"])

    # Apply update_log_grams -> rescales kcal from 150 (30g) to 250 (50g)
    grams_res = client.post(
        "/api/coach/apply",
        json={
            "action": {
                "type": "update_log_grams",
                "summary": "Cashew Mix auf 50g ändern",
                "params": {"log_id": lid, "grams": 50},
            },
            "active_date": "2026-12-17",
        },
    )
    assert grams_res.status_code == 200
    day2 = client.get("/api/day/2026-12-17").json()
    updated = next(lg for lg in day2["logs"] if lg["id"] == lid)
    assert updated["grams"] == 50
    assert updated["kcal"] == 250.0


def test_coach_create_food_and_update_food_with_string_numbers(client: TestClient):
    # Create a new food via coach action and also log 200g of it
    res = client.post(
        "/api/coach/apply",
        json={
            "action": {
                "type": "create_food",
                "summary": "Hüttenkäse 0.8% hinzufügen & 200g loggen",
                "params": {
                    "name": "Hüttenkäse 0.8%",
                    "kcal_per_100g": "82 kcal",
                    "protein_per_100g": "13.0g",
                    "carbs_per_100g": 3.0,
                    "fat_per_100g": 0.8,
                    "also_log_grams": "200g",
                    "meal_type": "snack",
                },
            },
            "active_date": "2026-12-18",
        },
    )
    assert res.status_code == 200
    assert "Hüttenkäse 0.8%" in res.json()["message"]

    foods = client.get("/api/foods", params={"q": "Hüttenkäse"}).json()
    assert len(foods) == 1
    fid = foods[0]["id"]
    assert foods[0]["kcal_per_100g"] == 82.0

    day = client.get("/api/day/2026-12-18").json()
    assert len(day["logs"]) == 1
    assert day["logs"][0]["kcal"] == 164.0

    # Update food macros via coach action and verify active day's log is recalculated
    upd = client.post(
        "/api/coach/apply",
        json={
            "action": {
                "type": "update_food",
                "summary": "Hüttenkäse kcal auf 90 korrigieren",
                "params": {"food_id": str(fid), "kcal_per_100g": "90 kcal"},
            },
            "active_date": "2026-12-18",
        },
    )
    assert upd.status_code == 200
    day2 = client.get("/api/day/2026-12-18").json()
    assert day2["logs"][0]["kcal"] == 180.0


def test_gemini_helper_prefers_lite_and_gemma_over_strong_models():
    from types import SimpleNamespace
    from app import gemini_helper

    gemini_helper._DISCOVERY_CACHE.clear()
    gemini_helper._DEAD_MODELS.clear()
    gemini_helper._COOLDOWNS.clear()

    fake_models = [
        SimpleNamespace(name="models/gemini-2.5-pro", supported_actions=["generateContent"]),
        SimpleNamespace(name="models/gemini-3.5-flash", supported_actions=["generateContent"]),
        SimpleNamespace(name="models/gemini-3.5-flash-lite", supported_actions=["generateContent"]),
        SimpleNamespace(name="models/gemma-4-31b-it", supported_actions=["generateContent"]),
    ]
    fake_client = SimpleNamespace(models=SimpleNamespace(list=lambda: fake_models))
    candidates = gemini_helper.discover_gemini_models(fake_client, prefer_strong_models=False)

    assert "gemini-2.5-pro" not in candidates
    assert candidates[0] == "gemini-3.5-flash-lite"
    assert candidates.index("gemma-4-31b-it") < candidates.index("gemini-3.5-flash")


def test_migrate_water_250_to_300_only_recent_250ml():
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from app.database import Base
    from app.main import _migrate_water_250_to_300
    from app.models import WaterLog

    eng = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Session = sessionmaker(autocommit=False, autoflush=False, bind=eng)
    Base.metadata.create_all(bind=eng)
    db = Session()
    try:
        db.add_all([
            WaterLog(log_date="2026-12-10", amount_ml=250),  # older than 2 weeks -> untouched
            WaterLog(log_date="2026-12-15", amount_ml=250),  # within 2 weeks -> 300
            WaterLog(log_date="2026-12-27", amount_ml=250),  # within 2 weeks -> 300
            WaterLog(log_date="2026-12-20", amount_ml=500),  # non-250 ml -> untouched
        ])
        db.commit()

        updated = _migrate_water_250_to_300(db)
        assert updated == 2

        rows = {
            (r.log_date, r.amount_ml)
            for r in db.query(WaterLog).all()
        }
        assert rows == {
            ("2026-12-10", 250),
            ("2026-12-15", 300),
            ("2026-12-27", 300),
            ("2026-12-20", 500),
        }

        # Idempotent: adding a new 250 ml entry later must not be touched by a second call
        db.add(WaterLog(log_date="2026-12-27", amount_ml=250))
        db.commit()
        assert _migrate_water_250_to_300(db) == 0
    finally:
        db.close()


def test_energy_balance_decoupled_and_outlier_resistant():
    from app.main import _compute_energy_balance

    end_d = date(2027, 1, 1)
    nutrition = {
        (end_d - timedelta(days=i)).isoformat(): {"kcal": 2280.0}
        for i in range(30)
    }
    weights = {
        "2026-12-03": 64.45,
        "2026-12-10": 63.00,  # single dehydration outlier dip
        "2026-12-15": 64.45,
        "2026-12-17": 64.88,
        "2026-12-19": 64.00,
        "2026-12-22": 65.00,
        "2026-12-25": 64.75,
    }

    eb7 = _compute_energy_balance(nutrition, weights, end_d, display_days=7)
    eb14 = _compute_energy_balance(nutrition, weights, end_d, display_days=14)
    eb30 = _compute_energy_balance(nutrition, weights, end_d, display_days=30)

    assert eb7["sufficient_data"] is True
    assert eb14["sufficient_data"] is True
    assert eb30["sufficient_data"] is True
    # Baseline must not collapse on 7d/14d and should remain consistent across tabs
    assert eb7["estimated_tdee_kcal"] == eb14["estimated_tdee_kcal"] == eb30["estimated_tdee_kcal"]
    assert 2050 <= eb14["estimated_tdee_kcal"] <= 2400
    assert -1.0 <= eb14["monthly_rate_kg"] <= 1.0


def test_energy_balance_sparse_cut_shrinks_toward_tdee_prior():
    from app.main import _compute_energy_balance

    end_d = date(2027, 2, 10)
    nutrition = {
        (end_d - timedelta(days=i)).isoformat(): {"kcal": 1700.0}
        for i in range(10)
    }
    weights = {
        "2027-02-01": 65.0,
        "2027-02-04": 65.2,
        "2027-02-07": 64.9,
    }

    eb = _compute_energy_balance(nutrition, weights, end_d, display_days=14)
    assert eb["sufficient_data"] is True
    # Should stay anchored near physiological prior (~2200), not collapse toward 1700 intake
    assert eb["estimated_tdee_kcal"] > 2000
    assert eb["daily_balance_kcal"] < -300


def test_energy_balance_stops_at_food_logging_gap():
    from app.main import _compute_energy_balance

    end_d = date(2027, 1, 1)
    # Active food streak: last 14 days only; 25-day food-logging gap before that
    nutrition = {
        (end_d - timedelta(days=i)).isoformat(): {"kcal": 2400.0}
        for i in range(14)
    }
    weights = {
        # Weigh-ins during unlogged gap (should be excluded)
        (end_d - timedelta(days=40)).isoformat(): 60.0,
        (end_d - timedelta(days=30)).isoformat(): 62.0,
        # Weigh-ins during active streak
        (end_d - timedelta(days=13)).isoformat(): 64.5,
        (end_d - timedelta(days=7)).isoformat(): 64.6,
        (end_d - timedelta(days=1)).isoformat(): 64.7,
    }

    eb = _compute_energy_balance(nutrition, weights, end_d, display_days=30)
    assert eb["sufficient_data"] is True
    assert eb["weigh_ins"] == 3
    assert 2100 <= eb["estimated_tdee_kcal"] <= 2500


def test_energy_balance_period_trend_weight_changes_by_range():
    from app.main import _compute_energy_balance

    end_d = date(2027, 1, 1)
    nutrition = {
        (end_d - timedelta(days=i)).isoformat(): {"kcal": 2400.0}
        for i in range(30)
    }
    weights = {
        "2026-07-09": 62.76,
        "2026-08-06": 62.96,
        "2026-09-03": 63.68,
        "2026-10-08": 63.88,
        "2026-11-26": 64.50,
        "2026-12-03": 64.45,
        "2026-12-10": 63.00,  # outlier dip
        "2026-12-17": 64.88,
        "2026-12-19": 64.00,
        "2026-12-22": 65.00,
        "2026-12-25": 64.75,
    }

    eb7 = _compute_energy_balance(nutrition, weights, end_d, display_days=7)
    eb14 = _compute_energy_balance(nutrition, weights, end_d, display_days=14)
    eb30 = _compute_energy_balance(nutrition, weights, end_d, display_days=30)
    eb90 = _compute_energy_balance(nutrition, weights, end_d, display_days=90)
    eb180 = _compute_energy_balance(nutrition, weights, end_d, display_days=180)

    # No weigh-in in last 7d (Dec 26..Jan 1) -> None instead of fake 0 or bogus spike
    assert eb7["period_weight_change_kg"] is None
    assert eb7["period_weigh_ins"] == 0
    # Longer windows reflect cumulative trend gain smoothly
    assert eb14["period_weight_change_kg"] is not None
    assert eb30["period_weight_change_kg"] is not None
    assert eb90["period_weight_change_kg"] > eb30["period_weight_change_kg"]
    assert eb180["period_weight_change_kg"] > eb90["period_weight_change_kg"]
    assert 1.3 <= eb180["period_weight_change_kg"] <= 2.2
    assert eb14["expected_monthly_rate_kg"] == round(eb14["daily_balance_kcal"] * 30.0 / 7700.0, 2)





