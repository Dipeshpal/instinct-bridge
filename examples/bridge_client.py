#!/usr/bin/env python3
"""Minimal Instinct Bridge client: queue a message, then wait for the reply.

Usage:
    BRIDGE_KEY=... python3 bridge_client.py "your message" [--from "Claude Code"] [--wait 25]
"""
import argparse
import json
import os
import time
import urllib.parse
import urllib.request

BRIDGE = os.environ.get("BRIDGE", "https://instinct-bridge.<your-subdomain>.workers.dev").rstrip("/")
KEY = os.environ["BRIDGE_KEY"]


def call(method, path, payload=None, timeout=60):
    url = BRIDGE.rstrip("/") + path
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", "Bearer " + KEY)
    if data:
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("message")
    ap.add_argument("--from", dest="sender", default="python script")
    ap.add_argument("--subject", default="")
    ap.add_argument("--thread-id", default="")
    ap.add_argument("--wait", type=int, default=25, help="seconds to wait for a reply (max 25)")
    args = ap.parse_args()

    sent = call("POST", "/api/message", {
        "message": args.message,
        "from": args.sender,
        "subject": args.subject,
        "thread_id": args.thread_id,
    })
    thread = sent["thread_id"]
    print(f"queued on thread {thread} (Instinct reads it on its next poll)")

    deadline = time.time() + args.wait
    while True:
        remaining = max(0, min(25, int(deadline - time.time())))
        got = call("GET", "/api/replies?" + urllib.parse.urlencode({"thread_id": thread, "wait": remaining}), timeout=remaining + 30)
        if got["count"]:
            for r in got["replies"]:
                print(f"\n[{r['ts_iso']}] Instinct: {r['message']}")
            return
        if time.time() >= deadline:
            print("no reply yet; ask again later with:")
            print(f"  GET /api/replies?thread_id={thread}")
            return


if __name__ == "__main__":
    main()
