from pydantic import field_validator
from pydantic_settings import BaseSettings
from pathlib import Path


class Settings(BaseSettings):
    """Application settings."""

    # API
    api_title: str = "Dagster Designer API"
    api_version: str = "0.1.0"
    api_prefix: str = "/api/v1"

    # CORS
    # tauri://localhost (macOS/Linux) and http://tauri.localhost (Windows) are
    # the origins Tauri's packaged webview loads the UI from.
    cors_origins: list[str] = [
        "http://localhost:5173",
        "http://localhost:3000",
        "tauri://localhost",
        "http://tauri.localhost",
    ]

    # Storage
    data_dir: Path = Path("./data")
    projects_dir: Path = Path("./projects")

    # Git
    default_branch: str = "main"

    @field_validator("data_dir", "projects_dir")
    @classmethod
    def _absolute(cls, value: Path) -> Path:
        # Make these absolute once, at startup. Scaffolding runs commands from
        # inside projects_dir, so a relative path such as the default
        # "./projects" would be applied twice (projects/projects/...) and the
        # new project could not be found. The desktop app passes absolute
        # paths; this matters when the backend runs from a source checkout.
        return value.expanduser().resolve()

    class Config:
        env_file = ".env"
        env_file_encoding = "utf-8"
        # Ignore env vars we don't explicitly declare (OPENAI_API_KEY,
        # ANTHROPIC_API_KEY, etc.) so they flow through to os.getenv without
        # tripping pydantic's "extra_forbidden" validation.
        extra = "ignore"
        # Run validators on default values too, so the default "./projects"
        # also becomes absolute.
        validate_default = True


settings = Settings()

# Ensure directories exist
settings.data_dir.mkdir(parents=True, exist_ok=True)
settings.projects_dir.mkdir(parents=True, exist_ok=True)
