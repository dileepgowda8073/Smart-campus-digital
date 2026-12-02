"""Cloud data-ingestion + processing pipeline.

MQTT (paho network thread) -> asyncio queue -> twin sync -> anomaly detection (rules + ML)
-> buffered DB writes -> batched WebSocket push to dashboards.
"""
from __future__ import annotations

import asyncio
import json
import logging
import socket
from datetime import datetime, timedelta, timezone

import paho.mqtt.client as mqtt
from fastapi import WebSocket

from . import metrics as M
from .anomaly import Alert, AnomalyDetector
from .config import Settings
from .db import Database
from .forecast import ForecastService
from .ml_anomaly import ROOM_TYPES as ML_ROOM_TYPES
from .ml_anomaly import RoomAnomalyModel
from .twin import DigitalTwin, load_campus, utcnow

log = logging.getLogger("twin.runtime")

TELEMETRY_TOPIC = "campus/telemetry/+/+"
STATUS_TOPIC = "campus/status/simulator"

ALLOWED_COMMANDS: dict[str, set[str]] = {
    "classroom": {"lights_off", "hvac_off", "all_off", "reset"},
    "lab": {"lights_off", "hvac_off", "all_off", "reset"},
    "water_tank": {"pump"},
    "campus": {"outage", "restore"},
}


class MqttBridge:
    """Runs paho-mqtt in its own thread (works on Windows/Linux alike) and hands messages to asyncio."""

    def __init__(self, s: Settings, loop: asyncio.AbstractEventLoop, queue: asyncio.Queue) -> None:
        self.loop, self.queue, self.connected = loop, queue, False
        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"digital-twin-{socket.gethostname()}")
        if s.mqtt_username:
            self.client.username_pw_set(s.mqtt_username, s.mqtt_password)
        self.client.on_connect = self._on_connect
        self.client.on_disconnect = self._on_disconnect
        self.client.on_message = self._on_message
        self.client.reconnect_delay_set(1, 30)
        self.host, self.port = s.mqtt_host, s.mqtt_port

    def start(self) -> None:
        self.client.connect_async(self.host, self.port, keepalive=30)
        self.client.loop_start()

    def stop(self) -> None:
        self.client.loop_stop()
        self.client.disconnect()

    def publish(self, topic: str, payload: dict, qos: int = 1) -> None:
        info = self.client.publish(topic, json.dumps(payload), qos=qos)
        if info.rc != mqtt.MQTT_ERR_SUCCESS:
            raise ConnectionError(f"publish failed ({mqtt.error_string(info.rc)})")

    def _on_connect(self, client, _u, _f, rc, _p) -> None:
        if rc.is_failure:
            log.error("MQTT connection refused: %s", rc)
            return
        self.connected = True
        M.MQTT_CONNECTED.set(1)
        client.subscribe([(TELEMETRY_TOPIC, 0), (STATUS_TOPIC, 1)])
        log.info("connected to mqtt://%s:%s, subscribed to %s", self.host, self.port, TELEMETRY_TOPIC)

    def _on_disconnect(self, _c, _u, _f, rc, _p) -> None:
        self.connected = False
        M.MQTT_CONNECTED.set(0)
        log.warning("MQTT disconnected (%s)", rc)

    def _on_message(self, _c, _u, msg) -> None:
        self.loop.call_soon_threadsafe(self._enqueue, msg.topic, msg.payload)

    def _enqueue(self, topic: str, payload: bytes) -> None:
        try:
            self.queue.put_nowait((topic, payload))
        except asyncio.QueueFull:
            M.INGEST_ERRORS.labels("queue_full").inc()


class Runtime:
    def __init__(self, settings: Settings) -> None:
        self.s = settings
        self.campus = load_campus(settings.campus_file)
        self.twin = DigitalTwin(self.campus, settings.stale_after_s)
        self.detector = AnomalyDetector()
        self.db = Database(settings.database_url)
        self.forecast = ForecastService(self.campus, settings.forecast_bucket_min, settings.forecast_horizon_min)
        self._train_lock = asyncio.Lock()
        self.anomaly = RoomAnomalyModel(self.campus, settings.anomaly_quantile, settings.anomaly_consecutive)
        self._anomaly_lock = asyncio.Lock()
        self.queue: asyncio.Queue = asyncio.Queue(maxsize=20000)
        self.clients: set[WebSocket] = set()
        self.events: list[dict] = []
        self.bridge: MqttBridge | None = None
        self.archiver = None
        self._tasks: list[asyncio.Task] = []

    # -------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        await self.db.init()
        self.bridge = MqttBridge(self.s, asyncio.get_running_loop(), self.queue)
        self.bridge.start()
        if self.s.s3_bucket:
            from .archiver import S3Archiver
            self.archiver = S3Archiver(self.s, self.db)
            self._spawn(self.archiver.run())
        await self._load_forecast_history()
        self._spawn(self._consume(), self._broadcast(), self._flush(), self._housekeeping(), self._forecast_loop(),
                    self._anomaly_loop())

    def _spawn(self, *coros) -> None:
        def report(t: asyncio.Task) -> None:
            if not t.cancelled() and t.exception():
                log.error("background task %s died", t.get_name(), exc_info=t.exception())

        for c in coros:
            t = asyncio.create_task(c)
            t.add_done_callback(report)
            self._tasks.append(t)

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        if self.bridge:
            self.bridge.stop()
        try:
            await self.db.flush()
        finally:
            await self.db.engine.dispose()

    # -------------------------------------------------------------- ingestion
    async def _consume(self) -> None:
        while True:
            topic, payload = await self.queue.get()
            try:
                await self.process(topic, payload)
            except Exception:  # noqa: BLE001 - one bad message must not stop the pipeline
                M.INGEST_ERRORS.labels("internal").inc()
                log.exception("failed to process message on %s", topic)

    async def process(self, topic: str, payload: bytes) -> None:
        now = utcnow()
        if topic == STATUS_TOPIC:
            self.twin.simulator_online = payload.decode(errors="replace") == "online"
            return
        try:
            msg = json.loads(payload)
        except ValueError:
            M.INGEST_ERRORS.labels("bad_json").inc()
            return
        try:
            st = self.twin.apply(msg, now)
        except KeyError:
            M.INGEST_ERRORS.labels("unknown_asset").inc()
            return
        except (ValueError, TypeError):
            M.INGEST_ERRORS.labels("bad_payload").inc()
            return
        M.MQTT_MESSAGES.labels(st["type"]).inc()
        ts = now
        try:
            dev_ts = datetime.fromisoformat(msg["ts"])
            dev_ts = dev_ts if dev_ts.tzinfo else dev_ts.replace(tzinfo=timezone.utc)
            lag = (now - dev_ts).total_seconds()
            if abs(lag) < 300:  # trust device clock only when it is sane (NTP-synced)
                ts = dev_ts
                M.INGEST_LAG.observe(max(0.0, lag))
        except (KeyError, ValueError, TypeError):
            pass
        stored = self.db.buffer_telemetry(msg, ts, self.s.db_sample_s)
        await self._handle(self.detector.evaluate(self.twin.spec[st["id"]], st["metrics"], now))
        # the ML models see exactly the stored readings: the same sampling they are trained on
        if stored and st["type"] == "energy_meter":
            self.forecast.observe(st["id"], msg.get("sim_time"), ts, st["metrics"])
        elif stored and st["type"] in ML_ROOM_TYPES:
            self.anomaly.observe(st["id"], st["metrics"], msg.get("sim_time"), ts)

    async def _handle(self, events: list[tuple[str, Alert]]) -> None:
        for kind, alert in events:
            self.events.append({"event": kind, "alert": alert.to_dict()})
            log.log(logging.WARNING if kind == "opened" else logging.INFO, "alert %s: [%s] %s", kind, alert.severity, alert.message)
            try:
                await self.db.save_alert(alert, kind)
            except Exception:  # noqa: BLE001
                log.exception("could not persist alert")

    # ----------------------------------------------------------- control loop
    async def send_command(self, asset_id: str, action: str, params: dict, source: str = "user") -> dict:
        typ = "campus" if asset_id == "campus" else self.twin.spec[asset_id]["type"]
        if action not in ALLOWED_COMMANDS.get(typ, set()):
            raise ValueError(f"action '{action}' not supported for {typ}")
        if not self.bridge or not self.bridge.connected:
            raise ConnectionError("not connected to MQTT broker")
        payload = {"action": action, **params, "source": source, "ts": utcnow().isoformat()}
        self.bridge.publish(f"campus/cmd/{asset_id}", payload)
        M.COMMANDS.labels(action, source).inc()
        await self.db.save_command(asset_id, action, params, source)
        log.info("command -> %s %s %s (%s)", asset_id, action, params, source)
        return payload

    async def _auto_actions(self, now: datetime) -> None:
        if not self.s.auto_shutoff:
            return
        for alert in list(self.detector.active.values()):
            if alert.kind != "energy_waste" or alert.action_taken:
                continue
            if (now - alert.started_at).total_seconds() >= self.s.auto_shutoff_after_s:
                try:
                    await self.send_command(alert.asset_id, "all_off", {}, source="auto")
                except (ConnectionError, ValueError) as e:
                    log.warning("auto shut-off failed: %s", e)
                    continue
                alert.action_taken = "Lights/AC switched off automatically"
                await self._handle([("updated", alert)])

    # ------------------------------------------------------------- background
    async def _broadcast(self) -> None:
        while True:
            await asyncio.sleep(self.s.broadcast_interval_s)
            now = utcnow()
            for aid in self.twin.check_stale(now):
                await self._handle(self.detector.offline(self.twin.spec[aid], now))
            await self._auto_actions(now)
            changed = self.twin.pop_dirty()
            events, self.events = self.events, []
            summary = self.twin.summary()
            active = self.detector.active_alerts()
            M.export_summary(summary, active)
            if not (changed or events) or not self.clients:
                continue
            await self.push({"type": "delta", "assets": changed, "summary": summary,
                             "alerts": [a.to_dict() for a in active], "events": events})

    async def push(self, message: dict) -> None:
        data = json.dumps(message, default=str)
        dead = []
        for ws in list(self.clients):
            try:
                await asyncio.wait_for(ws.send_text(data), timeout=5)
            except Exception:  # noqa: BLE001 - slow or closed client
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)
        M.WS_CLIENTS.set(len(self.clients))

    def snapshot_message(self) -> dict:
        return {"type": "snapshot", "assets": self.twin.snapshot(), "summary": self.twin.summary(),
                "alerts": [a.to_dict() for a in self.detector.active_alerts()]}

    async def _flush(self) -> None:
        while True:
            await asyncio.sleep(2)
            try:
                M.DB_ROWS.inc(await self.db.flush())
            except Exception:  # noqa: BLE001
                log.exception("telemetry flush failed")

    # ------------------------------------------------------------- forecasting
    async def _load_forecast_history(self) -> None:
        since = utcnow() - timedelta(days=self.s.retention_days)
        rows = await self.db.asset_rows(list(self.forecast.meter_to_building), since)
        self.forecast.reset_history()  # no await below: live observations can't interleave
        for r in rows:
            self.forecast.observe(r.asset_id, r.sim_time, r.ts, r.metrics)
        log.info("forecast history loaded: %d meter rows, %.0f%% of first-training requirement",
                 len(rows), self.forecast.progress() * 100)

    async def retrain_forecast(self, reload: bool = False) -> dict | None:
        if self._train_lock.locked():
            raise RuntimeError("training already in progress")
        async with self._train_lock:
            if reload:  # e.g. after a backfill was written straight into the database
                await self._load_forecast_history()
            info = await asyncio.to_thread(self.forecast.train, self.forecast.snapshot())
        if info is None:
            return None
        M.FORECAST_TRAININGS.inc()
        for b, m in info["metrics"].items():
            if m.get("mae_kw") is not None:
                M.FORECAST_MAE.labels(b).set(m["mae_kw"])
                M.FORECAST_COVERAGE.labels(b).set(m["interval_coverage"])
            if m.get("skill_vs_persistence") is not None:
                M.FORECAST_SKILL.labels(b).set(m["skill_vs_persistence"])
        if self.archiver:  # simple model registry: versioned artefacts in object storage
            try:
                await self.archiver.put_model(self.forecast.export(), info)
            except Exception:  # noqa: BLE001
                log.exception("could not upload forecast model")
        return info

    async def _forecast_loop(self) -> None:
        next_train = 0.0
        while True:
            now = asyncio.get_running_loop().time()
            if now >= next_train and self.forecast.progress() >= 1 and not self._train_lock.locked():
                try:
                    trained = await self.retrain_forecast()
                    next_train = now + (self.s.forecast_retrain_s if trained else 60)
                except Exception:  # noqa: BLE001
                    log.exception("forecast training failed")
                    next_train = now + 120
            hour_ahead = 60 // self.forecast.bucket_min - 1
            for b in list(self.forecast.series):
                try:
                    f = self.forecast.forecast(b)
                    if len(f["forecast"]) > hour_ahead:
                        M.FORECAST_NEXT_HOUR.labels(b).set(f["forecast"][hour_ahead]["p50"])
                except Exception:  # noqa: BLE001
                    log.exception("forecast inference failed for %s", b)
            await asyncio.sleep(30)

    # ----------------------------------------------------------- ML anomalies
    async def retrain_anomaly(self) -> dict | None:
        if self._anomaly_lock.locked():
            raise RuntimeError("training already in progress")
        async with self._anomaly_lock:
            since = utcnow() - timedelta(days=self.s.retention_days)
            rows = await self.db.asset_rows(list(self.anomaly.specs), since)
            info = await asyncio.to_thread(self.anomaly.train, rows)
        if info is None:
            return None
        m = info["metrics"]
        M.ANOMALY_TRAININGS.inc()
        M.ANOMALY_FLAG_RATE.set(m["flag_rate"])
        if self.archiver:
            try:
                await self.archiver.put_model(self.anomaly.export(), info, name="room-anomaly")
            except Exception:  # noqa: BLE001
                log.exception("could not upload anomaly model")
        return info

    async def _anomaly_train(self) -> float:
        """One scheduled training attempt; returns seconds until the next one."""
        try:
            return self.s.anomaly_retrain_s if await self.retrain_anomaly() else 120
        except RuntimeError:
            return 60
        except Exception:  # noqa: BLE001
            log.exception("anomaly model training failed")
            return 300

    async def _anomaly_loop(self) -> None:
        loop = asyncio.get_running_loop()
        next_train, training = loop.time() + 15, None  # let the first telemetry flush land
        while True:
            if training is None and loop.time() >= next_train:
                training = asyncio.create_task(self._anomaly_train())
            if training is not None and training.done():
                next_train, training = loop.time() + training.result(), None
            events = self.anomaly.score_pending(self.detector, utcnow())
            M.ML_ANOMALIES.inc(sum(1 for kind, _ in events if kind == "opened"))
            await self._handle(events)
            await asyncio.sleep(2)

    async def _housekeeping(self) -> None:
        while True:
            try:
                n = await self.db.purge(self.s.retention_days)
                if n:
                    log.info("retention: deleted %d telemetry rows", n)
            except Exception:  # noqa: BLE001
                log.exception("retention job failed")
            await asyncio.sleep(3600)
