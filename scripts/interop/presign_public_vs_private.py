#!/usr/bin/env python3
"""Expired / future-dated presigned URL against a PRIVATE and a PUBLIC bucket of a scratch lv-s3 (read-only probes)."""
import datetime, hashlib, hmac, http.client, os, sys, urllib.parse

HOST, ENV = "127.0.0.1:19000", "/root/.hermes/cache/scratch/lvs3-interop/creds.env"
creds = dict(l[7:].strip().split("=", 1) for l in open(ENV) if l.startswith("export "))
ak, sk = creds["AWS_ACCESS_KEY_ID"], creds["AWS_SECRET_ACCESS_KEY"]


def presign(path, expires, signed_at):
    amz = signed_at.strftime("%Y%m%dT%H%M%SZ"); ds = amz[:8]; scope = f"{ds}/us-east-1/s3/aws4_request"
    q = {"X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": f"{ak}/{scope}", "X-Amz-Date": amz,
         "X-Amz-Expires": str(expires), "X-Amz-SignedHeaders": "host"}
    cq = "&".join(f"{urllib.parse.quote(k, safe='')}={urllib.parse.quote(v, safe='')}" for k, v in sorted(q.items()))
    cr = "\n".join(["GET", urllib.parse.quote(path, safe="/~"), cq, f"host:{HOST}\n", "host", "UNSIGNED-PAYLOAD"])
    sts = "\n".join(["AWS4-HMAC-SHA256", amz, scope, hashlib.sha256(cr.encode()).hexdigest()])
    k = ("AWS4" + sk).encode()
    for m in (ds, "us-east-1", "s3", "aws4_request"):
        k = hmac.new(k, m.encode(), hashlib.sha256).digest()
    return cq + "&X-Amz-Signature=" + hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()


def get(path_q):
    c = http.client.HTTPConnection(HOST, timeout=30); c.request("GET", path_q); r = c.getresponse(); b = r.read(); c.close()
    return r.status, (b[:90].decode("latin1").replace("\n", " ") if r.status != 200 else "")


now = datetime.datetime.now(datetime.timezone.utc)
for bucket in ("interop-private", "interop-public"):
    p = f"/{bucket}/browser/pic.png" if bucket == "interop-public" else f"/{bucket}/probe/p.txt"
    print(f"== {bucket}")
    for label, exp, at in (("valid now (300 s)", 300, now), ("signed 40 min ago, valid 10 min (EXPIRED)", 600, now - datetime.timedelta(minutes=40)),
                           ("signed 40 min ago, valid 2 h (still valid)", 7200, now - datetime.timedelta(minutes=40)),
                           ("dated 30 min in the future (beyond skew)", 300, now + datetime.timedelta(minutes=30)),
                           ("tampered signature", 300, now)):
        q = presign(p, exp, at)
        if label.startswith("tampered"):
            q = q[:-1] + ("0" if q[-1] != "0" else "1")
        print(f"  {label:48s} -> {get(p + '?' + q)}")
    print(f"  {'no signature at all':48s} -> {get(p)}")
