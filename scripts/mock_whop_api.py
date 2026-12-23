"""Mock Whop REST API for live end-to-end verification.

Serves the two endpoints the licensing service uses, with real request
shapes (recorded to a log for assertions):
- POST /api/v1/checkout_configurations  → checkout response (purchase_url)
- GET  /api/v1/memberships/{id}         → authoritative membership object
- GET  /api/v1/payments/{id}             → authoritative payment object
- POST /api/v1/mock/payments             → test control: register a
       payment's authoritative state (status/refund fields/variant/
       metadata) so refund/dispute restore scenarios can drive it

Run: python3 scripts/mock_whop_api.py  (127.0.0.1:8901)
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer

LOG = "/tmp/mock-whop-requests.log"


def iso_in(days: float) -> str:
    t = datetime.now(timezone.utc) + timedelta(days=days)
    return t.strftime("%Y-%m-%dT%H:%M:%S.000Z")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _record(self, payload=None) -> None:
        with open(LOG, "a") as f:
            f.write(
                json.dumps(
                    {
                        "method": self.command,
                        "path": self.path,
                        "headers": {
                            k: v
                            for k, v in self.headers.items()
                            if k.lower()
                            in ("authorization", "api-version-date", "idempotency-key", "content-type")
                        },
                        "body": payload,
                    }
                )
                + "\n"
            )

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(length) or b"{}")
        self._record(payload)
        if self.path == "/api/v1/mock/payments":
            # test control: register the authoritative state of a payment
            pid = payload.get("id", "")
            if pid:
                PAYMENTS[pid] = payload
                self._send(200, {"registered": pid})
            else:
                self._send(400, {"error": {"code": "bad_request"}})
            return
        if self.path == "/api/v1/checkout_configurations":
            license_id = (payload.get("metadata") or {}).get("license_id", "")
            variant = payload.get("variant_id", "")
            self._send(
                200,
                {
                    "id": f"ch_live_{license_id[:12]}",
                    "object": "checkout_configuration",
                    "purchase_url": f"https://sandbox.whop.com/checkout/{license_id[:12]}-{variant}",
                    "metadata": payload.get("metadata"),
                    "created_at": iso_in(0),
                },
            )
            return
        self._send(404, {"error": {"code": "not_found"}})

    def do_GET(self) -> None:
        self._record()
        if self.path.startswith("/api/v1/payments/"):
            pid = self.path.rsplit("/", 1)[-1]
            if pid in PAYMENTS:
                self._send(200, PAYMENTS[pid])
            else:
                self._send(404, {"error": {"code": "not_found"}})
            return
        if self.path.startswith("/api/v1/memberships/"):
            self._send(
                200,
                {
                    "id": self.path.rsplit("/", 1)[-1],
                    "status": "active",
                    "current_period_start": iso_in(-30),
                    "current_period_end": iso_in(30),
                    "cancel_at_period_end": False,
                    "metadata": {},
                    "variant_id": "plan_live_monthly",
                    "created_at": iso_in(-30),
                    "updated_at": iso_in(0.001),
                },
            )
            return
        self._send(404, {"error": {"code": "not_found"}})


# authoritative payment states registered by the test driver
PAYMENTS: dict = {}


if __name__ == "__main__":
    open(LOG, "w").close()
    HTTPServer(("127.0.0.1", 8901), Handler).serve_forever()
