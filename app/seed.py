from __future__ import annotations

from sqlalchemy.orm import Session

from app.categories import infer_food_category
from app.models import AppState, Food, FoodLog, GoalSettings, MealTemplate, MealTemplateItem

STARTER_FOODS = [
    {
        "name": "Skyr Natur",
        "brand": "Generic EU",
        "aliases": "skyr, my skyr",
        "default_serving_g": 250.0,
        "default_serving_label": "250 g (1/2 Becher)",
        "kcal_per_100g": 63.0,
        "protein_per_100g": 11.0,
        "carbs_per_100g": 4.0,
        "fat_per_100g": 0.2,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 4.0,
        "sodium_mg_per_100g": 40.0,
        "is_favorite": True,
    },
    {
        "name": "Magerquark",
        "brand": "Generic DE",
        "aliases": "quark, speisequark",
        "default_serving_g": 250.0,
        "default_serving_label": "250 g",
        "kcal_per_100g": 67.0,
        "protein_per_100g": 12.0,
        "carbs_per_100g": 4.0,
        "fat_per_100g": 0.3,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 4.0,
        "sodium_mg_per_100g": 40.0,
        "is_favorite": True,
    },
    {
        "name": "Haferflocken (zart)",
        "brand": "Generic DE",
        "aliases": "oats, hafer, oatmeal",
        "default_serving_g": 60.0,
        "default_serving_label": "60 g",
        "kcal_per_100g": 372.0,
        "protein_per_100g": 13.5,
        "carbs_per_100g": 58.7,
        "fat_per_100g": 7.0,
        "fiber_per_100g": 10.0,
        "sugar_per_100g": 0.7,
        "sodium_mg_per_100g": 4.0,
        "is_favorite": True,
    },
    {
        "name": "Hähnchenbrustfilet (roh)",
        "brand": "Generic",
        "aliases": "chicken breast, hähnchen, chicken",
        "default_serving_g": 200.0,
        "default_serving_label": "200 g",
        "kcal_per_100g": 110.0,
        "protein_per_100g": 23.0,
        "carbs_per_100g": 0.0,
        "fat_per_100g": 1.8,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 0.0,
        "sodium_mg_per_100g": 65.0,
        "is_favorite": True,
    },
    {
        "name": "Ei (Größe M)",
        "brand": "Generic",
        "aliases": "egg, eggs, eier, hühnerei",
        "default_serving_g": 60.0,
        "default_serving_label": "1 Ei (60 g)",
        "kcal_per_100g": 143.0,
        "protein_per_100g": 12.6,
        "carbs_per_100g": 0.7,
        "fat_per_100g": 9.5,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 0.4,
        "sodium_mg_per_100g": 142.0,
        "is_favorite": True,
    },
    {
        "name": "Banane",
        "brand": "Fresh",
        "aliases": "banana, bananen",
        "default_serving_g": 120.0,
        "default_serving_label": "1 mittelgroße (120 g)",
        "kcal_per_100g": 89.0,
        "protein_per_100g": 1.1,
        "carbs_per_100g": 20.0,
        "fat_per_100g": 0.3,
        "fiber_per_100g": 2.6,
        "sugar_per_100g": 12.2,
        "sodium_mg_per_100g": 1.0,
        "is_favorite": True,
    },
    {
        "name": "Whey Protein",
        "brand": "Generic",
        "aliases": "protein powder, whey, protein shake",
        "default_serving_g": 30.0,
        "default_serving_label": "1 Scoop (30 g)",
        "kcal_per_100g": 385.0,
        "protein_per_100g": 78.0,
        "carbs_per_100g": 6.0,
        "fat_per_100g": 5.5,
        "fiber_per_100g": 1.0,
        "sugar_per_100g": 4.0,
        "sodium_mg_per_100g": 200.0,
        "is_favorite": True,
    },
    {
        "name": "Basmati Reis (ungekocht)",
        "brand": "Generic",
        "aliases": "rice, reis, basmati",
        "default_serving_g": 80.0,
        "default_serving_label": "80 g trocken",
        "kcal_per_100g": 350.0,
        "protein_per_100g": 7.5,
        "carbs_per_100g": 77.0,
        "fat_per_100g": 0.8,
        "fiber_per_100g": 1.3,
        "sugar_per_100g": 0.2,
        "sodium_mg_per_100g": 5.0,
        "is_favorite": False,
    },
    {
        "name": "Vollkornbrot",
        "brand": "Generic DE",
        "aliases": "brot, bread, wholegrain bread",
        "default_serving_g": 55.0,
        "default_serving_label": "1 Scheibe (55 g)",
        "kcal_per_100g": 215.0,
        "protein_per_100g": 7.5,
        "carbs_per_100g": 38.0,
        "fat_per_100g": 1.8,
        "fiber_per_100g": 7.5,
        "sugar_per_100g": 3.0,
        "sodium_mg_per_100g": 440.0,
        "is_favorite": False,
    },
    {
        "name": "Olivenöl",
        "brand": "Generic",
        "aliases": "olive oil, öl",
        "default_serving_g": 10.0,
        "default_serving_label": "1 EL (10 g)",
        "kcal_per_100g": 884.0,
        "protein_per_100g": 0.0,
        "carbs_per_100g": 0.0,
        "fat_per_100g": 100.0,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 0.0,
        "sodium_mg_per_100g": 0.0,
        "is_favorite": False,
    },
    # --- Personal Austrian Staples (Hofer / Billa / Spar) ---
    {
        "name": "Hofer Gehackte Tomaten",
        "brand": "Hofer",
        "aliases": "gehackte tomaten, tomaten dose, chopped tomatoes",
        "default_serving_g": 400.0,
        "default_serving_label": "1 Dose (400 g)",
        "kcal_per_100g": 20.0,
        "protein_per_100g": 1.3,
        "carbs_per_100g": 3.0,
        "fat_per_100g": 0.5,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 0.0,
        "sodium_mg_per_100g": 10.0,
        "is_favorite": True,
    },
    {
        "name": "Kings Crown Kichererbsen",
        "brand": "Kings Crown",
        "aliases": "kichererbsen, chickpeas",
        "default_serving_g": 265.0,
        "default_serving_label": "1 Dose (265 g)",
        "kcal_per_100g": 127.0,
        "protein_per_100g": 7.3,
        "carbs_per_100g": 16.0,
        "fat_per_100g": 2.2,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 0.0,
        "sodium_mg_per_100g": 0.0,
        "is_favorite": True,
    },
    {
        "name": "Hofer Pizzaweckerl",
        "brand": "Hofer",
        "aliases": "pizzaweckerl, pizza weckerl",
        "default_serving_g": 80.0,
        "default_serving_label": "1 Stück (80 g)",
        "kcal_per_100g": 267.5,
        "protein_per_100g": 7.5,
        "carbs_per_100g": 39.4,
        "fat_per_100g": 12.0,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 0.0,
        "sodium_mg_per_100g": 650.0,
        "is_favorite": True,
    },
    {
        "name": "Hofer Kartoffelweckerl",
        "brand": "Hofer",
        "aliases": "kartoffelweckerl, kartoffel weckerl",
        "default_serving_g": 110.0,
        "default_serving_label": "1 Stück (110 g)",
        "kcal_per_100g": 241.8,
        "protein_per_100g": 7.8,
        "carbs_per_100g": 50.0,
        "fat_per_100g": 0.8,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 0.0,
        "sodium_mg_per_100g": 0.0,
        "is_favorite": True,
    },
    {
        "name": "Billa Quinoa (roh)",
        "brand": "Billa",
        "aliases": "quinoa, quinoa raw, billa quinoa",
        "default_serving_g": 80.0,
        "default_serving_label": "80 g trocken",
        "kcal_per_100g": 401.1,
        "protein_per_100g": 13.2,
        "carbs_per_100g": 68.9,
        "fat_per_100g": 6.8,
        "fiber_per_100g": 6.4,
        "sugar_per_100g": 0.0,
        "sodium_mg_per_100g": 0.0,
        "is_favorite": False,
    },
    {
        "name": "Hofer Gemüsenuggets All Seasons",
        "brand": "All Seasons / Hofer",
        "aliases": "gemüsenuggets, veggie nuggets",
        "default_serving_g": 20.0,
        "default_serving_label": "1 Stück (20 g)",
        "kcal_per_100g": 230.0,
        "protein_per_100g": 4.5,
        "carbs_per_100g": 27.5,
        "fat_per_100g": 11.0,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 3.5,
        "sodium_mg_per_100g": 600.0,
        "is_favorite": False,
    },
    {
        "name": "Hokkaido Kürbis",
        "brand": "Fresh",
        "aliases": "hokkaido, kürbis, pumpkin",
        "default_serving_g": 200.0,
        "default_serving_label": "200 g",
        "kcal_per_100g": 60.0,
        "protein_per_100g": 1.7,
        "carbs_per_100g": 12.0,
        "fat_per_100g": 0.5,
        "fiber_per_100g": 2.4,
        "sugar_per_100g": 0.0,
        "sodium_mg_per_100g": 0.0,
        "is_favorite": False,
    },
    {
        "name": "Frozen Waldbeeren Hofer",
        "brand": "Hofer",
        "aliases": "waldbeeren, beeren, frozen berries, berries",
        "default_serving_g": 100.0,
        "default_serving_label": "100 g",
        "kcal_per_100g": 50.0,
        "protein_per_100g": 1.0,
        "carbs_per_100g": 8.5,
        "fat_per_100g": 0.4,
        "fiber_per_100g": 4.5,
        "sugar_per_100g": 7.5,
        "sodium_mg_per_100g": 0.0,
        "is_favorite": False,
    },
    {
        "name": "Milsani Leichte Milch 0,9%",
        "brand": "Milsani / Hofer",
        "aliases": "milch, leichte milch, milk, milsani",
        "default_serving_g": 250.0,
        "default_serving_label": "250 ml",
        "kcal_per_100g": 41.0,
        "protein_per_100g": 3.4,
        "carbs_per_100g": 4.8,
        "fat_per_100g": 0.9,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 4.8,
        "sodium_mg_per_100g": 45.0,
        "is_favorite": True,
    },
    {
        "name": "Zuckerreinkerl Hofer",
        "brand": "Hofer",
        "aliases": "zuckerreinkerl, reinkerl",
        "default_serving_g": 110.0,
        "default_serving_label": "1 Stück (110 g)",
        "kcal_per_100g": 329.0,
        "protein_per_100g": 6.9,
        "carbs_per_100g": 54.0,
        "fat_per_100g": 9.1,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 25.0,
        "sodium_mg_per_100g": 0.0,
        "is_favorite": False,
    },
    {
        "name": "Milchbrötchen S-Budget",
        "brand": "S-Budget / Spar",
        "aliases": "milchbrötchen, s-budget milchbrötchen",
        "default_serving_g": 40.0,
        "default_serving_label": "1 Stück (40 g)",
        "kcal_per_100g": 340.0,
        "protein_per_100g": 8.8,
        "carbs_per_100g": 53.0,
        "fat_per_100g": 10.0,
        "fiber_per_100g": 1.8,
        "sugar_per_100g": 13.0,
        "sodium_mg_per_100g": 500.0,
        "is_favorite": False,
    },
    {
        "name": "Hofer Cucina Tortelloni Ricotta Spinat",
        "brand": "Cucina / Hofer",
        "aliases": "tortelloni, ricotta spinat, tortellini",
        "default_serving_g": 250.0,
        "default_serving_label": "1 Packung (250 g)",
        "kcal_per_100g": 279.0,
        "protein_per_100g": 11.0,
        "carbs_per_100g": 49.0,
        "fat_per_100g": 3.7,
        "fiber_per_100g": 2.9,
        "sugar_per_100g": 0.0,
        "sodium_mg_per_100g": 520.0,
        "is_favorite": True,
    },
    {
        "name": "S-Budget Cashew Cranberry Mix",
        "brand": "S-Budget / Spar",
        "aliases": "cashew cranberry, nussmix, trail mix, cashews",
        "default_serving_g": 30.0,
        "default_serving_label": "30 g",
        "kcal_per_100g": 490.0,
        "protein_per_100g": 11.0,
        "carbs_per_100g": 48.0,
        "fat_per_100g": 27.0,
        "fiber_per_100g": 3.5,
        "sugar_per_100g": 30.0,
        "sodium_mg_per_100g": 0.0,
        "is_favorite": False,
    },
    {
        "name": "Kings Crown Käferbohnen",
        "brand": "Kings Crown",
        "aliases": "käferbohnen, bohnen, beans",
        "default_serving_g": 250.0,
        "default_serving_label": "1 Dose (250 g)",
        "kcal_per_100g": 97.0,
        "protein_per_100g": 6.9,
        "carbs_per_100g": 12.0,
        "fat_per_100g": 0.7,
        "fiber_per_100g": 7.6,
        "sugar_per_100g": 0.0,
        "sodium_mg_per_100g": 0.0,
        "is_favorite": False,
    },
    {
        "name": "Hofer Cucina Pesto Rosso",
        "brand": "Cucina / Hofer",
        "aliases": "pesto rosso, pesto, rotes pesto",
        "default_serving_g": 95.0,
        "default_serving_label": "1/2 Glas (95 g)",
        "kcal_per_100g": 293.7,
        "protein_per_100g": 3.2,
        "carbs_per_100g": 4.8,
        "fat_per_100g": 28.4,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 3.1,
        "sodium_mg_per_100g": 379.0,
        "is_favorite": False,
    },
    {
        "name": "Cucina Pizza + Pomodoro",
        "brand": "Cucina / Hofer",
        "aliases": "pizza pomodoro, pizzateig, cucina pizza",
        "default_serving_g": 600.0,
        "default_serving_label": "1 Packung (600 g)",
        "kcal_per_100g": 186.0,
        "protein_per_100g": 6.2,
        "carbs_per_100g": 33.0,
        "fat_per_100g": 2.0,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 0.0,
        "sodium_mg_per_100g": 380.0,
        "is_favorite": False,
    },
    {
        "name": "Penne Vollkorn Pasta Spar",
        "brand": "Spar",
        "aliases": "vollkorn penne, penne, pasta, vollkorn nudeln",
        "default_serving_g": 100.0,
        "default_serving_label": "100 g trocken",
        "kcal_per_100g": 350.0,
        "protein_per_100g": 13.0,
        "carbs_per_100g": 66.0,
        "fat_per_100g": 2.2,
        "fiber_per_100g": 8.0,
        "sugar_per_100g": 3.0,
        "sodium_mg_per_100g": 0.0,
        "is_favorite": True,
    },
    {
        "name": "All Seasons Gemüseschnitzel",
        "brand": "All Seasons / Hofer",
        "aliases": "gemüseschnitzel, veggie schnitzel",
        "default_serving_g": 75.0,
        "default_serving_label": "1 Stück (75 g)",
        "kcal_per_100g": 225.3,
        "protein_per_100g": 5.5,
        "carbs_per_100g": 22.7,
        "fat_per_100g": 11.9,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 1.1,
        "sodium_mg_per_100g": 587.0,
        "is_favorite": False,
    },
    {
        "name": "S-Budget Vollmilch",
        "brand": "S-Budget / Spar",
        "aliases": "vollmilch, whole milk, s-budget milch",
        "default_serving_g": 250.0,
        "default_serving_label": "250 ml",
        "kcal_per_100g": 63.0,
        "protein_per_100g": 3.4,
        "carbs_per_100g": 4.8,
        "fat_per_100g": 3.5,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 4.8,
        "sodium_mg_per_100g": 45.0,
        "is_favorite": False,
    },
    {
        "name": "GymBeam Peanut Butter",
        "brand": "GymBeam",
        "aliases": "peanut butter, erdnussbutter, pb",
        "default_serving_g": 30.0,
        "default_serving_label": "30 g",
        "kcal_per_100g": 602.0,
        "protein_per_100g": 26.0,
        "carbs_per_100g": 14.0,
        "fat_per_100g": 50.0,
        "fiber_per_100g": 7.0,
        "sugar_per_100g": 4.5,
        "sodium_mg_per_100g": 10.0,
        "is_favorite": True,
    },
    {
        "name": "Honig",
        "brand": "Generic",
        "aliases": "honey, blütenhonig",
        "default_serving_g": 10.0,
        "default_serving_label": "10 g",
        "kcal_per_100g": 304.0,
        "protein_per_100g": 0.3,
        "carbs_per_100g": 82.0,
        "fat_per_100g": 0.0,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 82.0,
        "sodium_mg_per_100g": 4.0,
        "is_favorite": False,
    },
    {
        "name": "Mammut Formula 90 Protein Vanilla",
        "brand": "Mammut",
        "aliases": "mammut, mammut protein, vanilla protein, formula 90",
        "default_serving_g": 25.0,
        "default_serving_label": "1 Scoop (25 g)",
        "kcal_per_100g": 374.4,
        "protein_per_100g": 79.2,
        "carbs_per_100g": 4.0,
        "fat_per_100g": 2.4,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 2.0,
        "sodium_mg_per_100g": 150.0,
        "is_favorite": True,
    },
    {
        "name": "Milbona Frische Vollmilch 3,5%",
        "brand": "Milbona / Lidl",
        "aliases": "milbona milch, milbona vollmilch",
        "default_serving_g": 240.0,
        "default_serving_label": "240 ml",
        "kcal_per_100g": 64.1,
        "protein_per_100g": 3.4,
        "carbs_per_100g": 4.8,
        "fat_per_100g": 3.5,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 4.8,
        "sodium_mg_per_100g": 45.0,
        "is_favorite": False,
    },
    # --- Burrito V2 Ingredients ---
    {
        "name": "Tortil Love Tortilla Soft",
        "brand": "Tortil Love",
        "aliases": "tortilla, wrap",
        "default_serving_g": 60.0,
        "default_serving_label": "1 Stück (60 g)",
        "kcal_per_100g": 298.3,
        "protein_per_100g": 8.0,
        "carbs_per_100g": 49.0,
        "fat_per_100g": 7.5,
        "fiber_per_100g": 2.5,
        "sugar_per_100g": 2.5,
        "sodium_mg_per_100g": 550.0,
        "is_favorite": False,
    },
    {
        "name": "Milsani Cheddar gerieben",
        "brand": "Milsani / Hofer",
        "aliases": "cheddar, geriebener käse",
        "default_serving_g": 30.0,
        "default_serving_label": "30 g",
        "kcal_per_100g": 388.8,
        "protein_per_100g": 25.0,
        "carbs_per_100g": 1.0,
        "fat_per_100g": 32.0,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 0.5,
        "sodium_mg_per_100g": 700.0,
        "is_favorite": False,
    },
    {
        "name": "Kings Crown Kidneybohnen",
        "brand": "Kings Crown",
        "aliases": "kidneybohnen, kidney beans",
        "default_serving_g": 255.0,
        "default_serving_label": "1 Dose (255 g)",
        "kcal_per_100g": 108.0,
        "protein_per_100g": 7.8,
        "carbs_per_100g": 16.0,
        "fat_per_100g": 0.6,
        "fiber_per_100g": 6.5,
        "sugar_per_100g": 1.5,
        "sodium_mg_per_100g": 250.0,
        "is_favorite": False,
    },
    {
        "name": "Mais aus der Dose",
        "brand": "Generic",
        "aliases": "mais, corn, sweetcorn",
        "default_serving_g": 140.0,
        "default_serving_label": "140 g",
        "kcal_per_100g": 72.2,
        "protein_per_100g": 2.5,
        "carbs_per_100g": 13.5,
        "fat_per_100g": 1.0,
        "fiber_per_100g": 2.0,
        "sugar_per_100g": 5.0,
        "sodium_mg_per_100g": 200.0,
        "is_favorite": False,
    },
    {
        "name": "Zwiebel (roh)",
        "brand": "Fresh",
        "aliases": "zwiebel, onion, onions",
        "default_serving_g": 110.0,
        "default_serving_label": "1 Stück (110 g)",
        "kcal_per_100g": 40.0,
        "protein_per_100g": 1.1,
        "carbs_per_100g": 7.6,
        "fat_per_100g": 0.1,
        "fiber_per_100g": 1.7,
        "sugar_per_100g": 4.2,
        "sodium_mg_per_100g": 4.0,
        "is_favorite": False,
    },
    {
        "name": "Sonnenblumenöl",
        "brand": "Generic",
        "aliases": "sunflower oil, öl",
        "default_serving_g": 10.0,
        "default_serving_label": "1 EL (10 g)",
        "kcal_per_100g": 884.0,
        "protein_per_100g": 0.0,
        "carbs_per_100g": 0.0,
        "fat_per_100g": 100.0,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 0.0,
        "sodium_mg_per_100g": 0.0,
        "is_favorite": False,
    },
    {
        "name": "Sojasauce",
        "brand": "Generic",
        "aliases": "soy sauce, soja-sauce",
        "default_serving_g": 10.0,
        "default_serving_label": "10 ml",
        "kcal_per_100g": 55.0,
        "protein_per_100g": 8.0,
        "carbs_per_100g": 5.0,
        "fat_per_100g": 0.0,
        "fiber_per_100g": 0.0,
        "sugar_per_100g": 1.0,
        "sodium_mg_per_100g": 5500.0,
        "is_favorite": False,
    },
]

STARTER_MEALS = [
    {
        "name": "Müsli Morning",
        "notes": "Daily oats bowl",
        "items": [
            ("Haferflocken (zart)", 100.0),
            ("S-Budget Vollmilch", 250.0),
            ("GymBeam Peanut Butter", 30.0),
            ("Frozen Waldbeeren Hofer", 70.0),
            ("Honig", 10.0),
        ],
    },
    {
        "name": "Mammut Vanilla Protein Shake",
        "notes": "Daily protein shake",
        "items": [
            ("Mammut Formula 90 Protein Vanilla", 25.0),
            ("Milbona Frische Vollmilch 3,5%", 240.0),
        ],
    },
    {
        "name": "Burrito V2",
        "notes": "1 batch-prepped burrito (1/18 batch)",
        "items": [
            ("Hähnchenbrustfilet (roh)", 111.1),
            ("Tortil Love Tortilla Soft", 60.0),
            ("Zwiebel (roh)", 55.0),
            ("Kings Crown Kidneybohnen", 41.5),
            ("Kings Crown Käferbohnen", 41.5),
            ("Mais aus der Dose", 31.6),
            ("Milsani Cheddar gerieben", 27.8),
            ("Sonnenblumenöl", 6.1),
            ("Sojasauce", 3.1),
        ],
    },
]


def seed_starter_meals(db: Session) -> None:
    existing_meals = {m.name for m in db.query(MealTemplate).all()}
    foods_by_name = {f.name: f for f in db.query(Food).all()}
    for meal_def in STARTER_MEALS:
        if meal_def["name"] in existing_meals:
            continue
        tpl = MealTemplate(name=meal_def["name"], notes=meal_def["notes"])
        for fname, grams in meal_def["items"]:
            food = foods_by_name.get(fname)
            if food:
                tpl.items.append(MealTemplateItem(food_id=food.id, grams=grams))
        if tpl.items:
            db.add(tpl)
    db.commit()


def backfill_food_categories(db: Session) -> None:
    uncategorized = db.query(Food).filter((Food.category == "") | (Food.category.is_(None))).all()
    if not uncategorized:
        return
    for f in uncategorized:
        f.category = infer_food_category(
            f.name,
            f.brand,
            f.aliases,
            f.kcal_per_100g,
            f.protein_per_100g,
            f.carbs_per_100g,
            f.fat_per_100g,
        )
    db.commit()


def dedupe_exact_foods(db: Session) -> int:
    """Merge duplicate foods sharing the same normalized name (and same or generic/empty brand)."""
    generic_brands = {"", "generic", "generic de", "generic eu", "fresh"}
    foods = db.query(Food).order_by(Food.use_count.desc(), Food.id.asc()).all()
    groups: dict[str, list[Food]] = {}
    for f in foods:
        key = " ".join((f.name or "").strip().lower().split())
        if key:
            groups.setdefault(key, []).append(f)

    removed = 0
    for items in groups.values():
        if len(items) < 2:
            continue
        kept: list[Food] = []
        for cand in items:
            c_brand = " ".join((cand.brand or "").strip().lower().split())
            match = None
            for k in kept:
                k_brand = " ".join((k.brand or "").strip().lower().split())
                if k_brand == c_brand or k_brand in generic_brands or c_brand in generic_brands:
                    match = k
                    break
            if match is None:
                kept.append(cand)
                continue

            # Merge cand into match and repoint logs + meal templates
            match.use_count = (match.use_count or 0) + (cand.use_count or 0)
            if (match.brand or "").strip().lower() in generic_brands and c_brand not in generic_brands:
                match.brand = cand.brand
            if not (match.aliases or "").strip() and (cand.aliases or "").strip():
                match.aliases = cand.aliases
            match.is_favorite = bool(match.is_favorite or cand.is_favorite)

            db.query(FoodLog).filter(FoodLog.food_id == cand.id).update({FoodLog.food_id: match.id})
            for mt_item in db.query(MealTemplateItem).filter(MealTemplateItem.food_id == cand.id).all():
                already = (
                    db.query(MealTemplateItem)
                    .filter(
                        MealTemplateItem.template_id == mt_item.template_id,
                        MealTemplateItem.food_id == match.id,
                    )
                    .first()
                )
                if already:
                    db.delete(mt_item)
                else:
                    mt_item.food_id = match.id
            db.delete(cand)
            removed += 1

    if removed:
        db.commit()
    return removed


def ensure_defaults(db: Session) -> None:
    goals = db.get(GoalSettings, 1)
    if goals is None:
        db.add(GoalSettings(id=1))
        db.commit()

    seeded = db.get(AppState, "starter_seeded")
    if seeded is None:
        if db.query(Food).count() == 0:
            for item in STARTER_FOODS:
                db.add(Food(**item))
            db.commit()
        seed_starter_meals(db)
        backfill_food_categories(db)
        dedupe_exact_foods(db)
        db.add(AppState(key="starter_seeded", value="1"))
        db.add(AppState(key="burrito_v2_meal_v1", value="1"))
        db.commit()
        return

    # One-time migration for existing DBs: upgrade Burrito V2 from single food to 9-ingredient Meal Template
    if db.get(AppState, "burrito_v2_meal_v1") is None:
        existing_foods = {f.name for f in db.query(Food).all()}
        for item in STARTER_FOODS:
            if item["name"] not in existing_foods and item["name"] != "Burrito V2":
                db.add(Food(**item))
        old_burrito = db.query(Food).filter(Food.name == "Burrito V2").first()
        if old_burrito:
            db.delete(old_burrito)
        db.commit()
        seed_starter_meals(db)
        db.add(AppState(key="burrito_v2_meal_v1", value="1"))
        db.commit()

    # Auto-categorize any existing foods that don't have a category yet & merge exact duplicates
    backfill_food_categories(db)
    dedupe_exact_foods(db)
