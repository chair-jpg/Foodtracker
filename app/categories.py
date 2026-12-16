from __future__ import annotations

FOOD_CATEGORIES: list[tuple[str, str]] = [
    ("protein", "Protein & Legumes"),
    ("grains", "Grains & Bakery"),
    ("produce", "Fruits & Veggies"),
    ("dairy", "Dairy"),
    ("pantry", "Nuts, Oils & Sauces"),
    ("meals", "Meals & Treats"),
    ("other", "Other"),
]

VALID_CATEGORY_KEYS = {k for k, _ in FOOD_CATEGORIES}

# Order matters slightly: check specific ready meals/treats before generic veggies (e.g. "Gemüsenuggets", "Pizzaweckerl")
_KEYWORD_RULES: list[tuple[str, tuple[str, ...]]] = [
    (
        "meals",
        (
            "tortelloni", "tortellini", "ravioli", "pizza", "nuggets", "schnitzel",
            "reinkerl", "zuckerreinkerl", "schoko", "chocolate", "kuchen", "cake",
            "cookie", "keks", "chips", "speiseeis", "vanilleeis", "ice cream", "riegel", "protein bar",
            "burger", "lasagne", "burrito", "croissant", "krapfen", "brownie",
            "muffin", "donut", "waffel", "pfannkuchen", "palatschinken", "pommes",
        ),
    ),
    (
        "grains",
        (
            "weckerl", "brötchen", "brot", "semmel", "tortilla", "wrap", "hafer",
            "oats", "quinoa", "penne", "pasta", "nudel", "spaghetti", "reis", "rice",
            "couscous", "bulgur", "mehl", "flour", "müsli", "granola", "cornflakes",
            "knäckebrot", "toast", "bagel", "ciabatta", "fladenbrot", "grieß",
        ),
    ),
    (
        "protein",
        (
            "kichererbsen", "chickpea", "käferbohnen", "kidneybohnen", "bohnen", "beans",
            "linsen", "lentil", "edamame", "tofu", "tempeh", "seitan", "hähnchen",
            "hühner", "chicken", "pute", "turkey", "rind", "beef", "schwein", "pork",
            "lachs", "salmon", "thunfisch", "tuna", "fisch", "fish", "garnele", "shrimp",
            "protein", "whey", "formula 90", "casein", "hühnerei", "eier", "egg",
            "schinken", "ham", "speck", "wurst",
        ),
    ),
    (
        "dairy",
        (
            "milch", "milk", "cheddar", "käse", "cheese", "mozzarella", "parmesan",
            "feta", "gouda", "topfen", "quark", "skyr", "joghurt", "yogurt", "yoghurt",
            "frischkäse", "cottage", "hüttenkäse", "butter", "rahm", "sahne", "obers",
            "kefir", "buttermilch", "ricotta",
        ),
    ),
    (
        "pantry",
        (
            "peanut butter", "erdnussbutter", "erdnussmus", "mandelmus", "tahini",
            "cashew", "cranberry", "nuss", "nut", "mandel", "almond", "walnuss",
            "haselnuss", "pistazie", "pesto", "sonnenblumenöl", "olivenöl", "rapsöl",
            "öl", "oil", "honig", "honey", "sojasauce", "soy sauce", "sauce", "soße",
            "ketchup", "senf", "mustard", "mayo", "essig", "vinegar", "sirup", "syrup",
            "marmelade", "jam", "chia", "leinsamen", "samen", "seeds", "zucker", "sugar",
            "kakao", "cocoa",
        ),
    ),
    (
        "produce",
        (
            "tomate", "tomato", "hokkaido", "kürbis", "pumpkin", "waldbeeren", "beeren",
            "berries", "erdbeere", "himbeere", "blaubeere", "heidelbeere", "banane",
            "banana", "apfel", "apple", "birne", "orange", "mandarine", "traube", "kiwi",
            "mango", "ananas", "melone", "avocado", "zwiebel", "onion", "knoblauch",
            "mais", "corn", "kartoffel", "potato", "süßkartoffel", "salat", "gurke",
            "paprika", "spinat", "brokkoli", "karotte", "möhre", "zucchini", "aubergine",
            "pilz", "champignon", "kohl", "kraut", "erbsen", "gemüse", "obst", "fruit",
            "veggie", "vegetable",
        ),
    ),
]


def normalize_category(raw: str | None) -> str:
    if not raw:
        return ""
    key = raw.strip().lower()
    return key if key in VALID_CATEGORY_KEYS else ""


def infer_food_category(
    name: str,
    brand: str = "",
    aliases: str = "",
    kcal_per_100g: float = 0.0,
    protein_per_100g: float = 0.0,
    carbs_per_100g: float = 0.0,
    fat_per_100g: float = 0.0,
) -> str:
    haystack = f"{name} {brand} {aliases}".lower()

    # Special cases where a word overlaps another category
    if "weckerl" in haystack or "brötchen" in haystack:
        return "grains"
    if "peanut butter" in haystack or "erdnussbutter" in haystack or "mandelbutter" in haystack:
        return "pantry"

    for cat, keywords in _KEYWORD_RULES:
        for kw in keywords:
            if kw in haystack:
                return cat

    # Macro-based fallback if no keyword matched
    if protein_per_100g >= 18:
        return "protein"
    if fat_per_100g >= 40:
        return "pantry"
    if 0 < kcal_per_100g <= 90 and protein_per_100g < 6:
        return "produce"
    return "other"
