"""Loopback only. Never follow redirects or forward the token to a proxy."""
from http.client import HTTPConnection
import json
import os


def main():
    conn = HTTPConnection("127.0.0.1", 8100, timeout=3)
    try:
        conn.request("GET", "/health", headers={
            "Authorization": "Bearer " + os.environ.get("PII_ANALYZER_TOKEN", ""),
        })
        with conn.getresponse() as response:
            if response.status != 200:
                return 1
            body = response.read(513)
            if len(body) > 512:
                return 1
            data = json.loads(body)
            return 0 if (data.get("status") == "ready" and data.get("profile") == "ru-contract-v2") else 1
    except Exception:
        return 1
    finally:
        conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
