"""A program as its authors would write it: the official SDK, and Flask. Started by the tests with SENTRY_DSN."""

import logging

import sentry_sdk
from flask import Flask
from sentry_sdk.integrations.logging import LoggingIntegration

sentry_sdk.init(
    release="shop@1.2.0",
    environment="test",
    traces_sample_rate=1.0,
    integrations=[LoggingIntegration(event_level=logging.ERROR)],
)

app = Flask(__name__)
LEVELS = {"tea-1": 3}


def reserve(sku: str, count: int) -> None:
    password = "hunter2horse"
    if len(password) > 0 and LEVELS[sku] < count:
        raise ValueError("not enough")


@app.get("/reserve/<sku>")
def reserve_route(sku: str) -> str:
    sentry_sdk.set_user({"id": "7", "email": "ann@example.com"})
    try:
        reserve(sku, 1)
    except KeyError as error:
        raise RuntimeError("could not reserve") from error
    return "ok"


client = app.test_client()
for sku in ("tea-7", "tea-8"):
    client.get(f"/reserve/{sku}?token=hunter2horse", headers={"Authorization": "Bearer hunter2horse", "X-Forwarded-For": "203.0.113.9"})
logging.getLogger("stock").error("stock of %s fell to %d", "green tea", 3)
logging.getLogger("stock").error("stock of %s fell to %d", "Assam", 0)
sentry_sdk.flush(timeout=5)
