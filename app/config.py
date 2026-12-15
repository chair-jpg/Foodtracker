from __future__ import annotations

import os
from pathlib import Path
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")


class Settings:
    GEMINI_API_KEY: str = os.getenv("GEMINI_API_KEY", "").strip()
    DATABASE_URL: str = os.getenv("DATABASE_URL", f"sqlite:///{(BASE_DIR / 'data' / 'foodtracker.db').as_posix()}").strip()
    APP_PASSWORD: str = os.getenv("APP_PASSWORD", "").strip()
    SESSION_SECRET: str = os.getenv("SESSION_SECRET", "dev-local-secret-change-in-prod").strip()


settings = Settings()
