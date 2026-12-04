"""Render the reviewed JSON array of public author keys to stdout."""
import json
import re
import sys
from pathlib import Path

keys = json.load(sys.stdin)
if not isinstance(keys, list) or not keys or not all(
    isinstance(key, str) and re.fullmatch(r"[0-9a-f]{64}", key) for key in keys
):
    sys.exit("expected a non-empty JSON array of lowercase hex public keys")

template = Path(__file__).with_name("config.toml").read_text()
marker = "pubkey_whitelist = []"
if template.count(marker) != 1:
    sys.exit("missing whitelist in relay configuration")
print(template.replace(marker, "pubkey_whitelist = " + json.dumps(sorted(set(keys)))), end="")
