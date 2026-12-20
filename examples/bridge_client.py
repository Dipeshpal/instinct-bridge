#!/usr/bin/env python3
"""Minimal Instinct Bridge client: queue a message, then wait for the reply.

Usage:
    # a registered client, in its own lane
    CLIENT_TOKEN=ibc_... python3 bridge_client.py "your message" [--session tty1] [--wait 25]

    # the old way: the bridge key, shared lane
    BRIDGE_KEY=... python3 bridge_client.py "your message" [--wait 25]
"""
import argparse
import json
import os
import time
import urllib.parse
import urllib.request

BRIDGE = os.environ.get("BRIDGE", "https://instinct-bridge.<your-subdomain>.workers.dev").rstrip("/")
CLIENT_TOKEN = os.environ.get("CLIENT_TOKEN", "")
KEY = os.environ.get("BRIDGE_KEY", "")
if not CLIENT_TOKEN and not KEY:
    raise SystemExit("set CLIENT_TOKEN (a client's own token) or BRIDGE_KEY")


def call(method, path, payload=None, timeout=60, session=""):
    url = BRIDGE + path
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if CLIENT_TOKEN:
        req.add_header("x-bridge-client", CLIENT_TOKEN)
    else:
        req.add_header("Authorization", "Bearer " + KEY)
    if session:
        req.add_header("x-bridge-session", session)
    if data:
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("message")
    ap.add_argument("--from", dest="sender", default="", help="optional label; the bridge uses your client name otherwise")
    ap.add_argument("--subject", default="")
    ap.add_argument("--thread-id", default="")
    ap.add_argument("--session", default=os.environ.get("CLIENT_SESSION", ""))
    ap.add_argument("--wait", type=int, default=25, help="seconds to wait for a reply (max 25)")
    args = ap.parse_args()

    who = call("GET", "/api/whoami", session=args.session)
    print("identity:", json.dumps(who.get("identity", {})))

    sent = call("POST", "/api/message", {
        "message": args.message,
        "from": args.sender,
        "subject": args.subject,
        "thread_id": args.thread_id,
    }, session=args.session)
    thread = sent["thread_id"]
    print(f"queued on thread {thread} (Instinct reads it on its next poll)")

    deadline = time.time() + args.wait
    while True:
        remaining = max(0, min(25, int(deadline - time.time())))
        got = call("GET", "/api/replies?" + urllib.parse.urlencode({"thread_id": thread, "wait": remaining}),
                   timeout=remaining + 30, session=args.session)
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
