"""Smart Campus Digital Twin - REST + WebSocket API (Application layer backend)."""
from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager
from datetime import timedelta
from typing import Literal

from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from prometheus_client import make_asgi_app
from pydantic import BaseModel, Field

from . import metrics as M
from .config import settings
from .runtime import ALLOWED_COMMANDS, Runtime
from .twin import utcnow
from .whatif import simulate_outage

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s: %(message)s")

rt = Runtime(settings)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await rt.start()
    yield
    await rt.stop()


app = FastAPI(title="Smart Campus Digital Twin API", version="0.1.0", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins, allow_methods=["*"], allow_headers=["*"])
app.mount("/metrics", make_asgi_app())


class CommandIn(BaseModel):
    action: str
    state: Literal["on", "off", "auto"] | None = None            # water pump
    buildings: list[str] | None = None                          # campus outage drill


class OutageIn(BaseModel):
    buildings: list[str] | None = Field(None, description="Building ids; empty = whole campus")
    duration_min: float = Field(60, gt=0, le=7 * 24 * 60)


def _asset(asset_id: str) -> dict:
    st = rt.twin.state.get(asset_id)
    if st is None:
        raise HTTPException(404, f"unknown asset '{asset_id}'")
    return st


@app.get("/api/health")
async def health():
    ok = rt.db.ok and bool(rt.bridge and rt.bridge.connected)
    return {"status": "ok" if ok else "degraded", "database": rt.db.ok,
            "mqtt_connected": bool(rt.bridge and rt.bridge.connected),
            "simulator_online": rt.twin.simulator_online,
            "assets_online": sum(s["online"] for s in rt.twin.state.values()),
            "archive_last_key": rt.archiver.last_key if rt.archiver else None}


@app.get("/api/campus")
async def campus():
    """Static model of the campus: buildings, assets, map geometry."""
    return rt.campus


@app.get("/api/twin")
async def twin():
    return {"summary": rt.twin.summary(), "assets": rt.twin.snapshot()}


@app.get("/api/twin/{asset_id}")
async def twin_asset(asset_id: str):
    st = _asset(asset_id)
    return {**st, "spec": rt.twin.spec[asset_id],
            "alerts": [a.to_dict() for a in rt.detector.active_alerts() if a.asset_id == asset_id]}


@app.get("/api/assets/{asset_id}/history")
async def history(asset_id: str, minutes: float = Query(30, gt=0, le=7 * 24 * 60),
                  bucket: int | None = Query(None, ge=10, le=24 * 3600, description="Average per N seconds")):
    _asset(asset_id)
    return await rt.db.history(asset_id, utcnow() - timedelta(minutes=minutes), bucket_s=bucket)


HEATMAP_METRICS = {"occupied", "people", "power_kw", "temperature", "humidity"}


@app.get("/api/analytics/heatmap")
async def heatmap(metric: str = "occupied", type: str = "classroom",
                  minutes: float = Query(7 * 24 * 60, gt=0, le=7 * 24 * 60)):
    """Average of a room metric per asset and campus hour of day (occupied = share of readings occupied)."""
    if metric not in HEATMAP_METRICS:
        raise HTTPException(400, f"metric must be one of {sorted(HEATMAP_METRICS)}")
    specs = [a for a in rt.campus["assets"] if a["type"] == type]
    if not specs:
        raise HTTPException(404, f"no assets of type '{type}'")
    rows = await rt.db.asset_rows([a["id"] for a in specs], utcnow() - timedelta(minutes=minutes))
    sums: dict[tuple[str, int], list[float]] = {}
    for r in rows:
        v = (r.metrics or {}).get(metric)
        if not isinstance(v, (bool, int, float)):
            continue
        hour = int(r.sim_time[11:13]) if r.sim_time and len(r.sim_time) >= 13 else r.ts.hour
        cell = sums.setdefault((r.asset_id, hour), [0.0, 0])
        cell[0] += float(v)
        cell[1] += 1
    assets = [{"id": a["id"], "name": a["name"], "building": a["building"],
               "values": [round(sums[(a["id"], h)][0] / sums[(a["id"], h)][1], 3) if (a["id"], h) in sums else None
                          for h in range(24)],
               "readings": sum(sums.get((a["id"], h), [0, 0])[1] for h in range(24))} for a in specs]
    return {"metric": metric, "type": type, "minutes": minutes, "hours": list(range(24)), "assets": assets,
            "rows": len(rows)}


@app.get("/api/energy/history")
async def energy_history(minutes: float = Query(30, gt=0, le=7 * 24 * 60), bucket: int = Query(20, ge=2, le=3600)):
    meters = {b["meter"]: b["id"] for b in rt.campus["buildings"] if b.get("meter")}
    return {"buildings": list(meters.values()),
            "points": await rt.db.energy_history(meters, utcnow() - timedelta(minutes=minutes), bucket)}


@app.get("/api/alerts")
async def alerts(active: bool = True, limit: int = Query(100, le=1000)):
    if active:
        return [a.to_dict() for a in rt.detector.active_alerts()]
    return await rt.db.recent_alerts(limit)


@app.get("/api/commands")
async def commands(limit: int = Query(50, le=500)):
    return {"allowed": {k: sorted(v) for k, v in ALLOWED_COMMANDS.items()}, "recent": await rt.db.recent_commands(limit)}


@app.post("/api/commands/{asset_id}", status_code=202)
async def command(asset_id: str, body: CommandIn):
    """Digital -> physical: send a control command to a device via MQTT."""
    if asset_id != "campus":
        _asset(asset_id)
    params = body.model_dump(exclude={"action"}, exclude_none=True)
    try:
        return await rt.send_command(asset_id, body.action, params)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    except ConnectionError as e:
        raise HTTPException(503, str(e)) from e


@app.post("/api/simulate/outage")
async def outage(body: OutageIn):
    """What-if analysis on the twin. Does NOT affect the physical campus."""
    try:
        return simulate_outage(rt.twin, body.buildings, body.duration_min)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


@app.get("/api/forecast")
async def forecast(building: str = "ALL"):
    """ML load forecast (median + 80% interval) for one building or the whole campus (ALL)."""
    try:
        return rt.forecast.forecast(building)
    except KeyError as e:
        raise HTTPException(404, f"unknown building '{building}'") from e


@app.post("/api/forecast/retrain")
async def forecast_retrain(reload: bool = False):
    """Retrain the forecasting models now (otherwise every FORECAST_RETRAIN_SECONDS).
    reload=true first rebuilds the training history from the database (use after a backfill)."""
    try:
        info = await rt.retrain_forecast(reload=reload)
    except RuntimeError as e:
        raise HTTPException(409, str(e)) from e
    if info is None:
        raise HTTPException(409, f"not enough history yet ({rt.forecast.progress():.0%} of one campus day)")
    return info


@app.get("/api/anomaly/model")
async def anomaly_model():
    """IsolationForest room-anomaly model: status, held-out evaluation and the latest score per room
    (lower = more unusual; readings below `threshold` count as anomalous)."""
    return {**rt.anomaly.model_info(), "threshold": rt.anomaly.threshold, "scores": rt.anomaly.scores}


@app.post("/api/anomaly/retrain")
async def anomaly_retrain():
    """Retrain the anomaly model now from the stored room telemetry (otherwise every ANOMALY_RETRAIN_SECONDS)."""
    try:
        info = await rt.retrain_anomaly()
    except RuntimeError as e:
        raise HTTPException(409, str(e)) from e
    if info is None:
        raise HTTPException(409, "not enough classroom/lab history yet")
    return info


@app.websocket("/ws")
async def ws(websocket: WebSocket):
    await websocket.accept()
    rt.clients.add(websocket)
    M.WS_CLIENTS.set(len(rt.clients))
    try:
        await websocket.send_json(rt.snapshot_message())
        while True:
            await websocket.receive_text()  # keep-alive / ignore client messages
    except WebSocketDisconnect:
        pass
    finally:
        rt.clients.discard(websocket)
        M.WS_CLIENTS.set(len(rt.clients))
