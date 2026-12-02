"""Runtime configuration (12-factor: everything comes from environment variables)."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]


def _bool(name: str, default: bool) -> bool:
    return os.getenv(name, str(default)).strip().lower() in ("1", "true", "yes", "on")


@dataclass(frozen=True)
class Settings:
    # Communication layer
    mqtt_host: str = os.getenv("MQTT_HOST", "localhost")
    mqtt_port: int = int(os.getenv("MQTT_PORT", "1883"))
    mqtt_username: str | None = os.getenv("MQTT_USERNAME") or None
    mqtt_password: str | None = os.getenv("MQTT_PASSWORD") or None

    # Storage. PostgreSQL in docker/k8s/AWS RDS; SQLite fallback for quick local runs.
    database_url: str = os.getenv("DATABASE_URL", "sqlite+aiosqlite:///./twin.db")
    db_sample_s: float = float(os.getenv("DB_SAMPLE_SECONDS", "10"))      # persist each asset at most every N s
    retention_days: float = float(os.getenv("RETENTION_DAYS", "7"))

    campus_file: str = os.getenv("CAMPUS_FILE", str(_ROOT / "config" / "campus.json"))
    stale_after_s: float = float(os.getenv("STALE_AFTER_SECONDS", "20"))  # device considered offline after
    broadcast_interval_s: float = float(os.getenv("BROADCAST_INTERVAL", "1"))

    # Closed-loop control: twin switches off rooms left on with nobody inside
    auto_shutoff: bool = _bool("AUTO_SHUTOFF", True)
    auto_shutoff_after_s: float = float(os.getenv("AUTO_SHUTOFF_AFTER_SECONDS", "30"))

    # Cloud storage (Amazon S3 or any S3-compatible store such as MinIO)
    s3_bucket: str | None = os.getenv("S3_BUCKET") or None
    s3_endpoint_url: str | None = os.getenv("S3_ENDPOINT_URL") or None
    s3_create_bucket: bool = _bool("S3_CREATE_BUCKET", False)
    archive_interval_s: float = float(os.getenv("ARCHIVE_INTERVAL_SECONDS", "300"))

    # ML load forecasting
    forecast_bucket_min: int = int(os.getenv("FORECAST_BUCKET_MINUTES", "5"))
    forecast_horizon_min: int = int(os.getenv("FORECAST_HORIZON_MINUTES", "120"))
    forecast_retrain_s: float = float(os.getenv("FORECAST_RETRAIN_SECONDS", "600"))

    # ML anomaly detection (IsolationForest on classroom/lab readings)
    anomaly_retrain_s: float = float(os.getenv("ANOMALY_RETRAIN_SECONDS", "1800"))
    anomaly_quantile: float = float(os.getenv("ANOMALY_QUANTILE", "0.005"))       # share of training readings scored anomalous
    anomaly_consecutive: int = int(os.getenv("ANOMALY_CONSECUTIVE", "3"))         # anomalous readings in a row before alerting

    cors_origins: list[str] = field(
        default_factory=lambda: [o.strip() for o in os.getenv("CORS_ORIGINS", "http://localhost:5173").split(",") if o.strip()]
    )


settings = Settings()
