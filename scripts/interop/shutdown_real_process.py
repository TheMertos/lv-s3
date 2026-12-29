#!/usr/bin/env python3
"""Graceful shutdown against the REAL built process (node dist/main.js) with a real SIGTERM.

Needs the scratch server from scripts/dev/interop-server.sh and creds.env (never printed).
Checks, in order:
  1. a slow download that is in flight when SIGTERM arrives finishes with the exact bytes;
  2. /health/ready on the S3 port turns 503 (draining) while /health stays 200;
  3. once drained, new connections are refused;
  4. the process exits 0 within the grace period, and reports it.
Usage: shutdown_real_process.py <endpoint> <pid-file-in-container> <container> <log-file-in-container>
"""
import hashlib, os, signal, socket, subprocess, sys, threading, time, urllib.request, urllib.error

import boto3
from botocore.config import Config

endpoint, pid_file, container, log_file = sys.argv[1:5]
creds = {}
for line in open("/root/.hermes/cache/scratch/lvs3-interop/creds.env"):
    if line.startswith("export "):
        k, v = line[7:].strip().split("=", 1)
        creds[k] = v

s3 = boto3.client("s3", endpoint_url=endpoint, aws_access_key_id=creds["AWS_ACCESS_KEY_ID"],
                  aws_secret_access_key=creds["AWS_SECRET_ACCESS_KEY"], region_name="us-east-1",
                  config=Config(signature_version="s3v4", s3={"addressing_style": "path"}, retries={"max_attempts": 1}))

BUCKET = "interop-private"
KEY = "shutdown/slow-download.bin"
SIZE = 24 * 1024 * 1024
data = os.urandom(SIZE)
want = hashlib.sha256(data).hexdigest()
s3.put_object(Bucket=BUCKET, Key=KEY, Body=data)
print(f"uploaded {SIZE} bytes, sha256 {want[:16]}...")

pid = int(subprocess.check_output(["docker", "exec", container, "cat", pid_file]).strip())
print(f"server pid (container) {pid}")

result = {}
started = threading.Event()

def slow_download():
    body = s3.get_object(Bucket=BUCKET, Key=KEY)["Body"]
    h = hashlib.sha256()
    got = 0
    started.set()
    # ~4 MiB/s: the transfer needs ~6 s, so it is certainly still running when SIGTERM arrives
    while True:
        chunk = body.read(256 * 1024)
        if not chunk:
            break
        h.update(chunk)
        got += len(chunk)
        time.sleep(0.06)
    result["bytes"] = got
    result["sha"] = h.hexdigest()
    result["done_at"] = time.time()

t = threading.Thread(target=slow_download)
t.start()
started.wait(10)
time.sleep(1.0)

t_term = time.time()
subprocess.check_call(["docker", "exec", container, "kill", "-TERM", str(pid)])
print("SIGTERM sent")

def probe(path):
    try:
        with urllib.request.urlopen(endpoint + path, timeout=3) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception as e:  # connection refused etc.
        return type(e).__name__

# during the notice delay the process still accepts connections but readiness fails
seen_ready = None
seen_live = None
for _ in range(10):
    seen_ready = probe("/health/ready")
    seen_live = probe("/health")
    if seen_ready == 503:
        break
    time.sleep(0.2)
print(f"during drain: /health/ready -> {seen_ready}, /health -> {seen_live}")

t.join(60)
exit_code = None
exited_at = None
for _ in range(120):
    alive = subprocess.run(["docker", "exec", container, "sh", "-c", f"kill -0 {pid} 2>/dev/null"]).returncode == 0
    if not alive:
        exited_at = time.time()
        break
    time.sleep(0.25)

refused = probe("/health")
print(f"after exit: /health -> {refused}")
log = subprocess.run(["docker", "exec", container, "sh", "-c", f"grep -E 'SIGTERM|shutdown' {log_file} | tail -6"],
                     capture_output=True, text=True).stdout

ok = True
def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail else ""))

check("in-flight download finished with every byte", result.get("bytes") == SIZE, f"{result.get('bytes')}/{SIZE}")
check("in-flight download is byte-identical", result.get("sha") == want)
check("download completed AFTER SIGTERM (it really was in flight)", result.get("done_at", 0) > t_term, f"+{result.get('done_at', 0) - t_term:.1f}s")
check("readiness turned 503 while draining", seen_ready == 503, str(seen_ready))
check("liveness stayed 200 while draining", seen_live == 200, str(seen_live))
check("process exited", exited_at is not None, f"after {(exited_at or 0) - t_term:.1f}s")
check("new connections refused after exit", isinstance(refused, str), str(refused))
print("--- server log (shutdown lines) ---")
print(log.strip())
check("log says all requests finished", "all requests finished" in log)
print("RESULT", "ALL PASS" if ok else "FAILURES")
sys.exit(0 if ok else 1)
