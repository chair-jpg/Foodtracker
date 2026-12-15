# FoodTracker

Personal Cronometer-style nutrition, calorie, macro, and weight tracker powered by **FastAPI + Gemini API** — built for European/German metric standards (`kcal`, `g`, `kg`, `ml`, `mg`, per-100g EU labels).

## Features
- **Voice / Dictation AI Logger**: Speak or type naturally (English or German) — Gemini matches your **Personal Food Library** and **Saved Meal Templates** first (recomputing exact macros server-side) and estimates unknown items with a 1-click *"Save to My Foods"* option.
- **Personal Food Library & Meal Templates**: Per-100g nutrition database (Calories, Protein, Carbs, Fat, Fiber, Sugar, Sodium + `Salz g → Natrium mg` converter), Gemini autofill helper, favorites, and reusable multi-ingredient meals.
- **Daily Dashboard & Goals**: Calorie & macro progress bars, fiber/sugar/sodium/water tracking with quick `+250 / +500 ml` buttons.
- **Weight & Trend Curves**: Daily weigh-ins (`kg`) with smoothed **7-day rolling averages**, daily/weekly calorie & protein curves, and ISO weekly average tables.
- **Mobile-First PWA**: Installable to your phone's home screen with optional single-user passphrase protection (`APP_PASSWORD`).

## Quick Start (Local)

```powershell
# 1. Create your .env file
Copy-Item .env.example .env
# Edit .env and set GEMINI_API_KEY=...

# 2. Run the app
.\.venv\Scripts\uvicorn.exe app.main:app --reload
```

Open `http://127.0.0.1:8000` in your browser.

## Run Tests

```powershell
.\.venv\Scripts\python.exe -m pytest -v
```

## Deploying to the Cloud (Phone + PC Access — Free)

### Option A: Vercel + Neon (Recommended — ~1s wake-up)
1. Create a free PostgreSQL database on **Neon** (`neon.tech`) and copy its `postgresql://...` connection string.
2. Push this repo to GitHub (`git push`).
3. Import `chair-jpg/Foodtracker` on **Vercel** (`vercel.com`) — it automatically uses `vercel.json` + `api/index.py`.
4. Add these **Environment Variables** in Vercel Project Settings:
   - `GEMINI_API_KEY` — your Google AI Studio key
   - `DATABASE_URL` — your Neon Postgres connection string
   - `APP_PASSWORD` — a personal PIN/passphrase to lock your app
   - `SESSION_SECRET` — any random string
5. Open your `https://<project>.vercel.app` URL on your phone and tap **Add to Home Screen**.

### Option B: Render + Neon
Uses `render.yaml` automatically via **New + → Blueprint** on Render.
