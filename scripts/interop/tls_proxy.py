#!/usr/bin/env python3
"""Tiny TLS-terminating reverse proxy for interop tests: https://127.0.0.1:<listen> -> http://127.0.0.1:<target>.
Gives SDKs the same code path they take against https://cdn.corenty.com (aws-chunked uploads with trailing checksums).
Throwaway self-signed cert (written to the scratch dir, key mode 600). Records its own PID in <scratch>/tlsproxy.pid.
Streams request bodies without buffering (HTTP/1.1, supports Transfer-Encoding: chunked from clients)."""
import os, socket, ssl, subprocess, sys, threading

listen_port = int(sys.argv[1]); target_port = int(sys.argv[2]); scratch = sys.argv[3]
os.makedirs(scratch, exist_ok=True)
key, crt = os.path.join(scratch, "tls.key"), os.path.join(scratch, "tls.crt")
if not os.path.exists(crt):
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", crt, "-days", "2",
                    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"], check=True, capture_output=True)
    os.chmod(key, 0o600)
open(os.path.join(scratch, "tlsproxy.pid"), "w").write(str(os.getpid()))
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain(crt, key)


def pump(src, dst):
    try:
        while True:
            d = src.recv(65536)
            if not d:
                break
            dst.sendall(d)
    except Exception:
        pass
    finally:
        try: dst.shutdown(socket.SHUT_WR)
        except Exception: pass


def handle(raw):
    try:
        c = ctx.wrap_socket(raw, server_side=True)
        u = socket.create_connection(("127.0.0.1", target_port))
        t = threading.Thread(target=pump, args=(c, u), daemon=True); t.start()
        pump(u, c)
        t.join(timeout=2)
    except Exception:
        pass
    finally:
        for s in (raw,):
            try: s.close()
            except Exception: pass


srv = socket.socket(); srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", listen_port)); srv.listen(64)
print("tls proxy on", listen_port, "->", target_port, flush=True)
while True:
    conn, _ = srv.accept()
    threading.Thread(target=handle, args=(conn,), daemon=True).start()
