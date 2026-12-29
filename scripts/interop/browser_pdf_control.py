#!/usr/bin/env python3
"""Control experiment: does headless Firefox/Chromium 'download' a PDF served by an INDEPENDENT server
(python http.server, no lv-s3 involved)? If yes, the 'Download is starting' seen with lv-s3 is browser behaviour,
not a server defect. Starts one child server, stops exactly that PID."""
import os, shutil, subprocess, sys, tempfile, time

which, node_path = sys.argv[1], sys.argv[2]
pdf = "/root/deliverables/SUBMISSION/QSTP-Accelerate/Corenty_QSTP-Accelerate_FounderCV.pdf"
d = tempfile.mkdtemp(prefix="ctl-", dir="/root/.hermes/cache/scratch")
shutil.copy(pdf, os.path.join(d, "cv.pdf"))
srv = subprocess.Popen([sys.executable, "-m", "http.server", "19555", "--bind", "127.0.0.1"], cwd=d,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    time.sleep(1)
    head = subprocess.run(["curl", "-sI", "http://127.0.0.1:19555/cv.pdf"], capture_output=True, text=True).stdout
    print("\n".join(l.strip() for l in head.splitlines() if l.lower().startswith(("content-type", "content-disp"))) or "(no content-disposition header)")
    env = dict(os.environ, NODE_PATH=node_path)
    r = subprocess.run(["node", "/root/projects/lv-s3/scripts/interop/browser_check.cjs", which,
                        "http://127.0.0.1:19555/cv.pdf", os.path.join(d, "out")], env=env, capture_output=True, text=True, timeout=120)
    for l in r.stdout.splitlines():
        if any(k in l for k in ("navigation note", "PASS", "FAIL", "own pids still alive")):
            print(l)
finally:
    srv.terminate(); srv.wait(5)
    shutil.rmtree(d, ignore_errors=True)
    print("control server stopped (own pid", srv.pid, ")")
