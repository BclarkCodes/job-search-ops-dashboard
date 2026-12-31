import json
import os
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from urllib.request import Request, urlopen

import server


class DashboardServerTests(unittest.TestCase):
    def setUp(self):
        os.environ["DASHBOARD_QUIET_LOGS"] = "1"
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "test_pipeline.db")
        self.store = server.PipelineStore(self.db_path)
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(self.store))
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.tmpdir.cleanup()

    def _req(self, method: str, path: str, body: dict | None = None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=data,
            method=method,
            headers={"Content-Type": "application/json"} if data else {},
        )
        with urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_health_and_version_endpoints(self):
        status, health = self._req("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(health["ok"])
        self.assertEqual(health["backend"], "sqlite")
        self.assertGreaterEqual(health["recordCount"], 5)

        status, ver = self._req("GET", "/api/version")
        self.assertEqual(status, 200)
        self.assertEqual(ver["dashboard_build"], server.BUILD_ID)

    def test_crud_and_monitor_sweep_log_events(self):
        status, created = self._req(
            "POST",
            "/api/applications",
            {
                "company": "Apex Telemetry",
                "role": "IT Operations Analyst",
                "stage": "Queued",
                "fit": "High",
                "deadline": "2026-12-01",
                "postingUrl": "",
            },
        )
        self.assertEqual(status, 201)
        app_id = created["id"]

        status, sweep = self._req("POST", "/api/monitors/run", {"refDate": "2026-12-30"})
        self.assertEqual(status, 200)
        self.assertGreaterEqual(sweep["failCount"], 1)
        self.assertGreaterEqual(sweep["warnCount"], 1)

        status, patched = self._req(
            "PATCH",
            f"/api/applications/{app_id}",
            {"stage": "Applied", "postingUrl": "https://jobs.example.com/apex"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(patched["stage"], "Applied")

        status, events_payload = self._req("GET", "/api/events")
        self.assertEqual(status, 200)
        self.assertGreaterEqual(len(events_payload["events"]), 3)


if __name__ == "__main__":
    unittest.main()
