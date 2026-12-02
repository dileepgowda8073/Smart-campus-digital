"""Prometheus metrics (Security & Monitoring layer). Scraped at GET /metrics."""
from prometheus_client import Counter, Gauge, Histogram

MQTT_MESSAGES = Counter("twin_mqtt_messages_total", "Telemetry messages received over MQTT", ["type"])
INGEST_ERRORS = Counter("twin_ingest_errors_total", "Messages rejected during ingestion", ["reason"])
INGEST_LAG = Histogram("twin_ingest_lag_seconds", "Device timestamp to twin update latency",
                       buckets=(0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5))
DB_ROWS = Counter("twin_db_rows_written_total", "Telemetry rows persisted")
COMMANDS = Counter("twin_commands_total", "Commands sent to the physical campus", ["action", "source"])
WS_CLIENTS = Gauge("twin_websocket_clients", "Connected dashboard clients")
ASSETS_ONLINE = Gauge("twin_assets_online", "Assets whose sensor node is reporting")
ACTIVE_ALERTS = Gauge("twin_active_alerts", "Open alerts", ["severity"])
MQTT_CONNECTED = Gauge("twin_mqtt_connected", "1 if the backend is connected to the broker")

FORECAST_MAE = Gauge("twin_forecast_mae_kw", "Backtest MAE of the load forecast", ["building"])
FORECAST_SKILL = Gauge("twin_forecast_skill", "1 - MAE/MAE(persistence) on the backtest", ["building"])
FORECAST_COVERAGE = Gauge("twin_forecast_interval_coverage", "Share of actuals inside the 80% interval", ["building"])
FORECAST_NEXT_HOUR = Gauge("campus_forecast_power_kw", "Forecast median power 60 campus-minutes ahead", ["building"])
FORECAST_TRAININGS = Counter("twin_forecast_trainings_total", "Completed model trainings")

ANOMALY_TRAININGS = Counter("twin_anomaly_model_trainings_total", "Completed anomaly-model trainings")
ANOMALY_FLAG_RATE = Gauge("twin_anomaly_flag_rate", "Share of held-out readings the anomaly model flags")
ML_ANOMALIES = Counter("twin_ml_anomalies_total", "ML anomaly alerts opened")

BUILDING_POWER = Gauge("campus_building_power_kw", "Building power draw", ["building"])
BUILDING_PEOPLE = Gauge("campus_building_people", "People inside a building", ["building"])
CLASSROOMS_OCCUPIED = Gauge("campus_classrooms_occupied", "Occupied classrooms")
PARKING_FREE = Gauge("campus_parking_free_slots", "Free parking slots", ["lot"])
WATER_LEVEL = Gauge("campus_water_level_percent", "Water tank level", ["tank"])


def export_summary(summary: dict, alerts: list) -> None:
    for b, kw in summary["power_by_building"].items():
        BUILDING_POWER.labels(b).set(kw)
    for b, n in summary["people_by_building"].items():
        BUILDING_PEOPLE.labels(b).set(n)
    CLASSROOMS_OCCUPIED.set(summary["classrooms"]["occupied"])
    for lot, v in summary["parking"]["lots"].items():
        if v["free"] is not None:
            PARKING_FREE.labels(lot).set(v["free"])
    for tank, lvl in summary["water_level_pct"].items():
        WATER_LEVEL.labels(tank).set(lvl)
    ASSETS_ONLINE.set(summary["assets_online"])
    counts = {"info": 0, "warning": 0, "critical": 0}
    for a in alerts:
        counts[a.severity] += 1
    for sev, n in counts.items():
        ACTIVE_ALERTS.labels(sev).set(n)
