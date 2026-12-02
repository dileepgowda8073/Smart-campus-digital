"""Cloud storage: periodically export telemetry to Amazon S3 (or MinIO locally) as
gzipped JSON Lines, partitioned by date/hour - ready for Athena, Glue or the
`aggregate_telemetry` Lambda in infra/aws/lambda."""
from __future__ import annotations

import asyncio
import gzip
import json
import logging
from datetime import datetime, timezone

from .config import Settings
from .db import Database

log = logging.getLogger("twin.archiver")


class S3Archiver:
    def __init__(self, settings: Settings, db: Database) -> None:
        import boto3  # imported lazily: only needed when S3 is configured

        self.bucket = settings.s3_bucket
        self.interval = settings.archive_interval_s
        self.create_bucket = settings.s3_create_bucket
        self.s3 = boto3.client("s3", endpoint_url=settings.s3_endpoint_url)
        self.db = db
        self.cursor: int | None = None
        self.last_key: str | None = None

    def _ensure_bucket(self) -> None:
        try:
            self.s3.head_bucket(Bucket=self.bucket)
        except Exception:  # noqa: BLE001
            if not self.create_bucket:
                raise
            self.s3.create_bucket(Bucket=self.bucket)
            log.info("created bucket %s", self.bucket)

    async def export_once(self) -> str | None:
        rows = await self.db.telemetry_since_id(self.cursor or 0)
        if not rows:
            return None
        now = datetime.now(timezone.utc)
        body = "\n".join(json.dumps({"id": r.id, "ts": r.ts.isoformat(), "asset_id": r.asset_id, "building": r.building,
                                     "type": r.type, "sim_time": r.sim_time, "metrics": r.metrics}) for r in rows)
        key = f"telemetry/dt={now:%Y-%m-%d}/hour={now:%H}/part-{now:%Y%m%dT%H%M%S}-{rows[0].id}.jsonl.gz"
        await asyncio.to_thread(self.s3.put_object, Bucket=self.bucket, Key=key,
                                Body=gzip.compress(body.encode()), ContentType="application/x-ndjson",
                                ContentEncoding="gzip")
        self.cursor = rows[-1].id
        self.last_key = key
        log.info("archived %d rows to s3://%s/%s", len(rows), self.bucket, key)
        return key

    async def put_model(self, blob: bytes, info: dict, name: str = "load-forecast") -> str:
        """Store a trained model + its metrics under models/<name>/<version>/ and update 'latest'."""
        version = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        meta = json.dumps(info, indent=2, default=str).encode()
        for prefix in (f"models/{name}/{version}", f"models/{name}/latest"):
            await asyncio.to_thread(self.s3.put_object, Bucket=self.bucket, Key=f"{prefix}/model.joblib", Body=blob)
            await asyncio.to_thread(self.s3.put_object, Bucket=self.bucket, Key=f"{prefix}/metrics.json", Body=meta,
                                    ContentType="application/json")
        log.info("uploaded %s model %s (%d kB)", name, version, len(blob) // 1024)
        return version

    async def run(self) -> None:
        await asyncio.to_thread(self._ensure_bucket)
        self.cursor = await self.db.max_telemetry_id()  # don't re-upload history after a restart
        while True:
            await asyncio.sleep(self.interval)
            try:
                await self.export_once()
            except Exception:  # noqa: BLE001
                log.exception("archive failed; will retry")
