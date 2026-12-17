"""Synthetic audit worker. The only transport is stdin/stdout of a network-isolated container."""
import hashlib
import importlib.metadata
import json
from pathlib import Path
import platform
import sys
import time

from services.pii.detector import RussianDetector, validate_texts, PROFILE

detector = RussianDetector()
print(json.dumps({
    "python": platform.python_version(),
    "packages": {x: importlib.metadata.version(x) for x in
                 ("presidio-analyzer", "natasha", "slovnet", "navec", "numpy")},
    "profile": PROFILE,
    "recognizers": len(detector.recognizers),
    "detectorSha256": hashlib.sha256(Path("services/pii/detector.py").read_bytes().replace(b"\r\n", b"\n")).hexdigest(),
}), flush=True)

# Preserve every string, repeated system prompts and schema labels included.
for line in sys.stdin:
    payload = json.loads(line)
    assert payload['profile'] == PROFILE
    texts = validate_texts(payload['texts'])
    started = time.monotonic()
    answer = detector.detect(texts, payload['turns'])
    print(json.dumps({"result": answer,
                      "ms": round((time.monotonic()-started)*1000, 3)}), flush=True)
