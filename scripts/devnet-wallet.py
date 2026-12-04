#!/usr/bin/env python3
"""Create/check an isolated browser-held DEVNET-only signer; print only public data."""
import argparse
import http.server
import json
import os
from pathlib import Path
import subprocess
import threading

args = argparse.ArgumentParser(description=__doc__)
args.add_argument("mode", choices=["initialize", "check"])
mode = args.parse_args().mode
os.umask(0o077)
profile = Path.home() / ".local/share/hedge-bet/devnet-wallet"
profile.mkdir(mode=0o700, parents=True, exist_ok=True)
if profile.is_symlink() or profile.stat().st_mode & 0o077:
    raise SystemExit("Wallet profile must be a private directory")
browser = os.environ.get("HEDGE_BET_CHROMIUM") or "/opt/google/chrome/google-chrome"
if not Path(browser).is_file():
    raise SystemExit("Set HEDGE_BET_CHROMIUM to a sandbox-capable Chromium executable")
ready = threading.Event()
data = {}

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path not in ["/?mode=initialize", "/?mode=check"]:
            self.send_error(404)
            return
        data = Path(__file__).with_suffix(".html").read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)
    def do_POST(self):
        size = int(self.headers.get("Content-Length", 0))
        if self.path != "/result" or not 1 <= size <= 512 or ready.is_set() or self.headers.get("Origin") != "http://127.0.0.1:43917":
            self.send_error(400)
            return
        data.update(json.loads(self.rfile.read(size)))
        self.send_response(204)
        self.end_headers()
        ready.set()

    def log_message(self, *_):
        pass

# Stable private loopback origin; do not expose this port or use this profile for mainnet.
with http.server.ThreadingHTTPServer(("127.0.0.1", 43917), Handler) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    run = subprocess.Popen([browser, "--headless", "--no-first-run", "--disable-background-networking",
                            "--disable-background-mode", "--user-data-dir=" + str(profile),
                            "http://127.0.0.1:43917/?mode=" + mode],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        if not ready.wait(9):
            raise SystemExit("Browser did not return a signer check")
    finally:
        if run.poll() is None:
            run.terminate()
            try:
                run.wait(8)
            except subprocess.TimeoutExpired:
                run.kill()
                run.wait()
        server.shutdown()
if not data.get("verified"):
    raise SystemExit(data.get("error", "Wallet not verified"))
if data.get("wallet") != "7ZBj3RYFBpZkM1yL68ym1MbhqH9Nv2jnFzKaBDPrbVsB":
    raise SystemExit("Unexpected devnet signer; do not fund or use this address")
if mode == "check" and not data.get("restored"):
    raise SystemExit("Wallet was not restored from the existing profile")
print(json.dumps({key:data[key] for key in ["wallet", "restored", "verified"]}))
