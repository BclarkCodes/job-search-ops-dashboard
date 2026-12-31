#!/usr/bin/env python3
"""
Zero-dependency SQLite + REST API + Static File Server for Job-Search & Operations Tracking Dashboard.

Features:
- Local SQLite persistence (pipeline.db by default, or custom path for tests)
- REST endpoints:
    GET    /api/version
    GET    /api/health
    GET    /api/applications
    POST   /api/applications
    PATCH  /api/applications/<id>
    DELETE /api/applications/<id>
    POST   /api/monitors/run
    GET    /api/events
- Background monitor thread executing periodic data-quality & deadline SLA sweeps
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sqlite3
import threading
import time
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

BUILD_ID = "2026.12.30-1"
ROOT_DIR = Path(__file__).resolve().parent

SEED_APPLICATIONS = [
    {
        "id": "APP-101",
        "company": "Northstar Cloud Systems",
        "role": "Junior Technical Operations Analyst",
        "reqId": "NCS-2026-441",
        "stage": "Interview",
        "fit": "High",
        "location": "Remote (US)",
        "appliedDate": "2026-12-10",
        "deadline": "2026-12-15",
        "nextFollowUp": "2027-01-03",
        "lastTouchDate": "2026-12-28",
        "resumeTag": "IT-Ops-v3",
        "postingUrl": "https://jobs.example.com/northstar/ncs-2026-441",
        "notes": "Technical screen passed; panel interview scheduled next week.",
    },
    {
        "id": "APP-102",
        "company": "Redwood Regional Health",
        "role": "IT Support Specialist I",
        "reqId": "RRH-8821",
        "stage": "Screen",
        "fit": "High",
        "location": "Hybrid",
        "appliedDate": "2026-12-16",
        "deadline": "2026-12-22",
        "nextFollowUp": "2026-12-27",
        "lastTouchDate": "2026-12-16",
        "resumeTag": "IT-Support-HIPAA-v2",
        "postingUrl": "https://jobs.example.com/redwood/rrh-8821",
        "notes": "Recruiter phone screen completed; send follow-up note.",
    },
    {
        "id": "APP-103",
        "company": "Crescent Harbor Logistics",
        "role": "Systems & EDI Operations Associate",
        "reqId": "CHL-309",
        "stage": "Applied",
        "fit": "High",
        "location": "On-Site",
        "appliedDate": "2026-12-23",
        "deadline": "2027-01-05",
        "nextFollowUp": "2027-01-02",
        "lastTouchDate": "2026-12-23",
        "resumeTag": "IT-Ops-v3",
        "postingUrl": "https://jobs.example.com/crescent/chl-309",
        "notes": "Emphasized shipment data verification and SQL reporting.",
    },
    {
        "id": "APP-104",
        "company": "CivicGrid Utilities",
        "role": "NOC & Infrastructure Support Technician",
        "reqId": "CGU-1140",
        "stage": "Queued",
        "fit": "High",
        "location": "Hybrid",
        "appliedDate": "",
        "deadline": "2027-01-01",
        "nextFollowUp": "",
        "lastTouchDate": "2026-12-27",
        "resumeTag": "IT-Support-v3",
        "postingUrl": "https://jobs.example.com/civicgrid/cgu-1140",
        "notes": "Tailor summary around Linux, networking, and background monitoring.",
    },
    {
        "id": "APP-107",
        "company": "Summit Campus Technology",
        "role": "Help Desk & Endpoint Analyst",
        "reqId": "SCT-204",
        "stage": "Queued",
        "fit": "Medium",
        "location": "On-Site",
        "appliedDate": "",
        "deadline": "2026-12-25",
        "nextFollowUp": "",
        "lastTouchDate": "2026-12-20",
        "resumeTag": "",
        "postingUrl": "",
        "notes": "Captured from job board; verify whether requisition reopened.",
    },
]

APP_FIELDS = [
    "id",
    "company",
    "role",
    "reqId",
    "stage",
    "fit",
    "location",
    "appliedDate",
    "deadline",
    "nextFollowUp",
    "lastTouchDate",
    "resumeTag",
    "postingUrl",
    "notes",
]


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def days_between(iso_a: str, iso_b: str) -> int | None:
    if not iso_a or not iso_b:
        return None
    try:
        da = dt.date.fromisoformat(iso_a[:10])
        db = dt.date.fromisoformat(iso_b[:10])
        return (db - da).days
    except ValueError:
        return None


class PipelineStore:
    def __init__(self, db_path: str | Path):
        self.db_path = str(db_path)
        self._lock = threading.Lock()
        self.last_monitor_run: str | None = None
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS applications (
                    id TEXT PRIMARY KEY,
                    company TEXT NOT NULL,
                    role TEXT NOT NULL,
                    reqId TEXT DEFAULT '',
                    stage TEXT DEFAULT 'Queued',
                    fit TEXT DEFAULT 'Medium',
                    location TEXT DEFAULT '',
                    appliedDate TEXT DEFAULT '',
                    deadline TEXT DEFAULT '',
                    nextFollowUp TEXT DEFAULT '',
                    lastTouchDate TEXT DEFAULT '',
                    resumeTag TEXT DEFAULT '',
                    postingUrl TEXT DEFAULT '',
                    notes TEXT DEFAULT ''
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS monitor_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts TEXT NOT NULL,
                    level TEXT NOT NULL,
                    source TEXT NOT NULL,
                    message TEXT NOT NULL
                )
                """
            )
            cur = conn.execute("SELECT COUNT(*) AS c FROM applications")
            if cur.fetchone()["c"] == 0:
                for item in SEED_APPLICATIONS:
                    self._insert_unlocked(conn, item)
                self._log_unlocked(
                    conn,
                    "INFO",
                    "db.seed",
                    f"Seeded {len(SEED_APPLICATIONS)} synthetic demonstration applications.",
                )

    def _insert_unlocked(self, conn: sqlite3.Connection, payload: dict) -> dict:
        record = {k: str(payload.get(k, "") or "") for k in APP_FIELDS}
        if not record["id"]:
            cur = conn.execute("SELECT COUNT(*) AS c FROM applications")
            record["id"] = f"APP-{101 + cur.fetchone()['c']}"
        if not record["stage"]:
            record["stage"] = "Queued"
        if not record["fit"]:
            record["fit"] = "Medium"
        conn.execute(
            f"""
            INSERT OR REPLACE INTO applications ({",".join(APP_FIELDS)})
            VALUES ({",".join("?" for _ in APP_FIELDS)})
            """,
            [record[k] for k in APP_FIELDS],
        )
        return record

    def _log_unlocked(self, conn: sqlite3.Connection, level: str, source: str, message: str) -> None:
        conn.execute(
            "INSERT INTO monitor_events (ts, level, source, message) VALUES (?, ?, ?, ?)",
            (utc_now_iso(), level, source, message),
        )

    def list_applications(self) -> list[dict]:
        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT * FROM applications ORDER BY id ASC").fetchall()
            return [dict(r) for r in rows]

    def create_application(self, payload: dict) -> dict:
        if not str(payload.get("company", "")).strip() or not str(payload.get("role", "")).strip():
            raise ValueError("Both 'company' and 'role' are required")
        with self._lock, self._connect() as conn:
            rec = self._insert_unlocked(conn, payload)
            self._log_unlocked(
                conn,
                "INFO",
                "api.create",
                f"Created {rec['id']} ({rec['company']} — {rec['role']}) in stage {rec['stage']}.",
            )
            return rec

    def update_application(self, app_id: str, patch: dict) -> dict | None:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT * FROM applications WHERE id = ?", (app_id,)).fetchone()
            if not row:
                return None
            merged = dict(row)
            for k in APP_FIELDS:
                if k != "id" and k in patch:
                    merged[k] = str(patch[k] if patch[k] is not None else "")
            conn.execute(
                f"UPDATE applications SET {','.join(f'{k}=?' for k in APP_FIELDS if k != 'id')} WHERE id = ?",
                [merged[k] for k in APP_FIELDS if k != "id"] + [app_id],
            )
            self._log_unlocked(
                conn,
                "INFO",
                "api.update",
                f"Updated {app_id} ({merged['company']}) -> stage={merged['stage']}.",
            )
            return merged

    def delete_application(self, app_id: str) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM applications WHERE id = ?", (app_id,))
            if cur.rowcount > 0:
                self._log_unlocked(conn, "INFO", "api.delete", f"Removed {app_id} from pipeline.")
                return True
            return False

    def list_events(self, limit: int = 40) -> list[dict]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM monitor_events ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
            return [dict(r) for r in rows]

    def run_monitors(self, ref_date: str | None = None) -> dict:
        today = ref_date or dt.date.today().isoformat()
        apps = self.list_applications()
        issues: list[dict] = []
        seen_reqs: dict[str, str] = {}

        for app in apps:
            aid = app["id"]
            label = f"{app['company']} — {app['role']} ({aid})"
            url = (app.get("postingUrl") or "").strip()

            if app["stage"] != "Closed" and not re.match(r"^https?://", url, re.I):
                issues.append({"appId": aid, "code": "MISSING_URL", "severity": "warn", "message": f"{label}: missing valid http(s) postingUrl."})

            if app["stage"] == "Queued" and app.get("deadline"):
                left = days_between(today, app["deadline"])
                if left is not None and left < 0:
                    issues.append({"appId": aid, "code": "OVERDUE_DEADLINE", "severity": "fail", "message": f"{label}: deadline {app['deadline']} expired while still Queued."})

            if app["stage"] in ("Applied", "Screen", "Interview") and app.get("nextFollowUp"):
                fu = days_between(today, app["nextFollowUp"])
                if fu is not None and fu < 0:
                    issues.append({"appId": aid, "code": "STALE_FOLLOWUP", "severity": "warn", "message": f"{label}: follow-up overdue since {app['nextFollowUp']}."})

            req = (app.get("reqId") or "").strip().lower()
            if req:
                key = f"{app['company'].strip().lower()}::{req}"
                if key in seen_reqs:
                    issues.append({"appId": aid, "code": "DUPLICATE_REQ", "severity": "fail", "message": f"{label}: duplicate reqId ({seen_reqs[key]})."})
                else:
                    seen_reqs[key] = aid

        fails = sum(1 for i in issues if i["severity"] == "fail")
        warns = sum(1 for i in issues if i["severity"] == "warn")
        score = 100 if not apps else max(0, 100 - fails * 15 - warns * 6)

        with self._lock, self._connect() as conn:
            self.last_monitor_run = utc_now_iso()
            level = "FAIL" if fails else ("WARN" if warns else "INFO")
            self._log_unlocked(
                conn,
                level,
                "monitor.sweep",
                f"Scanned {len(apps)} records (ref={today}): {fails} fail, {warns} warn, health={score}/100.",
            )

        return {
            "checkedCount": len(apps),
            "failCount": fails,
            "warnCount": warns,
            "healthScore": score,
            "issues": issues,
            "ranAt": self.last_monitor_run,
        }


def make_handler(store: PipelineStore):
    class DashboardHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(ROOT_DIR), **kwargs)

        def log_message(self, fmt, *args):
            # Quiet standard logs during automated testing
            if os.environ.get("DASHBOARD_QUIET_LOGS") == "1":
                return
            super().log_message(fmt, *args)

        def _send_json(self, status: int, data: dict | list) -> None:
            body = json.dumps(data).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self) -> dict:
            length = int(self.headers.get("Content-Length", "0") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8") or "{}")

        def do_GET(self):
            parsed = urlparse(self.path)
            path = parsed.path

            if path == "/api/version":
                return self._send_json(HTTPStatus.OK, {"dashboard_build": BUILD_ID})
            if path == "/api/health":
                apps = store.list_applications()
                return self._send_json(
                    HTTPStatus.OK,
                    {
                        "ok": True,
                        "backend": "sqlite",
                        "recordCount": len(apps),
                        "lastMonitorRun": store.last_monitor_run,
                    },
                )
            if path == "/api/applications":
                return self._send_json(HTTPStatus.OK, {"applications": store.list_applications()})
            if path == "/api/events":
                return self._send_json(HTTPStatus.OK, {"events": store.list_events(50)})

            return super().do_GET()

        def do_POST(self):
            path = urlparse(self.path).path
            try:
                payload = self._read_json()
            except json.JSONDecodeError:
                return self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON"})

            if path == "/api/applications":
                try:
                    created = store.create_application(payload)
                    return self._send_json(HTTPStatus.CREATED, created)
                except ValueError as exc:
                    return self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})

            if path == "/api/monitors/run":
                result = store.run_monitors(payload.get("refDate"))
                return self._send_json(HTTPStatus.OK, result)

            return self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown endpoint"})

        def do_PATCH(self):
            path = urlparse(self.path).path
            m = re.match(r"^/api/applications/([A-Za-z0-9_-]+)$", path)
            if not m:
                return self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown endpoint"})
            try:
                patch = self._read_json()
            except json.JSONDecodeError:
                return self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON"})
            updated = store.update_application(m.group(1), patch)
            if not updated:
                return self._send_json(HTTPStatus.NOT_FOUND, {"error": "Record not found"})
            return self._send_json(HTTPStatus.OK, updated)

        def do_DELETE(self):
            path = urlparse(self.path).path
            m = re.match(r"^/api/applications/([A-Za-z0-9_-]+)$", path)
            if not m:
                return self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown endpoint"})
            deleted = store.delete_application(m.group(1))
            if not deleted:
                return self._send_json(HTTPStatus.NOT_FOUND, {"error": "Record not found"})
            return self._send_json(HTTPStatus.OK, {"deleted": m.group(1)})

    return DashboardHandler


def start_background_monitor(store: PipelineStore, interval_sec: int = 120) -> threading.Thread:
    def loop():
        while True:
            try:
                store.run_monitors()
            except Exception:
                pass
            time.sleep(interval_sec)

    t = threading.Thread(target=loop, daemon=True)
    t.start()
    return t


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Job-Search & Operations Tracking Dashboard server.")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8080, help="Port (default: 8080)")
    parser.add_argument("--db", default=str(ROOT_DIR / "pipeline.db"), help="SQLite database path")
    args = parser.parse_args()

    store = PipelineStore(args.db)
    start_background_monitor(store, interval_sec=120)

    server = ThreadingHTTPServer((args.host, args.port), make_handler(store))
    print(f"Job-Search & Operations Dashboard listening on http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
        server.server_close()


if __name__ == "__main__":
    main()
