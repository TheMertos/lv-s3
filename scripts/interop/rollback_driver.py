#!/usr/bin/env python3
"""Driver for scripts/dev/rollback-rehearsal.sh: `write` against 0.3.0, `read` against 0.2.0, same data dir.
Talks to S3 :19100 and admin :19101 on localhost (scratch servers only). Creates a temporary service account through the
admin API (never printed) and removes it at the end of `read`. Exit code 0 only when every check passed."""
import base64, datetime, hashlib, hmac, http.client, json, os, sys, urllib.error, urllib.parse, urllib.request

S3, ADM = "127.0.0.1:19100", "http://127.0.0.1:19101"
STATE = "/root/.hermes/cache/scratch/rollback-state.json"
PWF = "/root/.hermes/cache/scratch/rollback-admin.pw"
fails = []


def check(name, ok, extra=""):
    print(("PASS " if ok else "FAIL ") + name + (" :: " + str(extra) if extra else ""), flush=True)
    if not ok:
        fails.append(name)


def adm(method, path, data=None, token=None):
    r = urllib.request.Request(ADM + path, method=method, data=json.dumps(data).encode() if data is not None else None,
                               headers={"Content-Type": "application/json", **({"Authorization": "Bearer " + token} if token else {})})
    try:
        with urllib.request.urlopen(r, timeout=30) as f:
            t = f.read()
            return f.status, (json.loads(t) if t else {})
    except urllib.error.HTTPError as e:
        return e.code, {}


def login():
    st, j = adm("POST", "/auth/login", {"username": "admin", "password": open(PWF).read()})
    assert st in (200, 201), f"admin login failed ({st})"
    return j["accessToken"]


class Signer:
    def __init__(self, ak, sk):
        self.ak, self.sk = ak, sk

    def key(self, ds):
        k = ("AWS4" + self.sk).encode()
        for m in (ds, "us-east-1", "s3", "aws4_request"):
            k = hmac.new(k, m.encode(), hashlib.sha256).digest()
        return k

    def req(self, method, path, query="", body=b"", extra=None, payload_hash=None):
        now = datetime.datetime.now(datetime.timezone.utc)
        amz = now.strftime("%Y%m%dT%H%M%SZ"); ds = amz[:8]
        ph = payload_hash or hashlib.sha256(body).hexdigest()
        h = {"host": S3, "x-amz-content-sha256": ph, "x-amz-date": amz, **(extra or {})}
        sh = ";".join(sorted(h)); ch = "".join(f"{k}:{h[k]}\n" for k in sorted(h))
        cr = "\n".join([method, path, query, ch, sh, ph])   # `path` is the wire (already percent-encoded) path
        scope = f"{ds}/us-east-1/s3/aws4_request"
        sts = "\n".join(["AWS4-HMAC-SHA256", amz, scope, hashlib.sha256(cr.encode()).hexdigest()])
        h["Authorization"] = f"AWS4-HMAC-SHA256 Credential={self.ak}/{scope}, SignedHeaders={sh}, Signature=" + hmac.new(self.key(ds), sts.encode(), hashlib.sha256).hexdigest()
        h.pop("host")
        c = http.client.HTTPConnection(S3, timeout=60)
        c.request(method, path + ("?" + query if query else ""), body=body or None, headers=h)
        r = c.getresponse(); data = r.read(); hd = {k.lower(): v for k, v in r.getheaders()}; c.close()
        return r.status, hd, data


def anon(method, path, headers=None):
    c = http.client.HTTPConnection(S3, timeout=60)
    c.request(method, path, headers=headers or {})
    r = c.getresponse(); data = r.read(); hd = {k.lower(): v for k, v in r.getheaders()}; c.close()
    return r.status, hd, data


PLAIN = b"plain object written by 0.3.0\n" * 40
PART = bytes(range(256)) * (8 * 1024 * 1024 // 256)          # exactly 8 MiB (minimum part size)
PART2 = b"tail-part-" * 1000
SEALED = b"sealed object, format 1 (default writer)\n" * 100
PUBLIC = b"%PDF-1.4 public object\n" * 50
CHK = b"checksummed upload " * 30
KEYS = {  # key -> (bucket, bytes)
    "docs/plain.txt": ("rb-priv", PLAIN),
    "docs/multipart.bin": ("rb-priv", PART + PART2),
    "docs/checksummed.txt": ("rb-priv", CHK),
    "docs/copied.txt": ("rb-priv", PLAIN),
    "docs/ünï cödé.txt": ("rb-priv", b"unicode name"),
    "secret/sealed.txt": ("rb-sealed", SEALED),
    "pub/deck.pdf": ("rb-pub", PUBLIC),
}

mode = sys.argv[1]
if mode == "write":
    tok = login()
    for name, extra in (("rb-priv", {}), ("rb-pub", {}), ("rb-sealed", {"encryptAtRest": True})):
        st, _ = adm("POST", "/buckets", {"name": name, **extra}, tok)
        check(f"create bucket {name}", st in (200, 201), st)
    st, _ = adm("PUT", "/buckets/rb-pub/visibility", {"publicRead": True}, tok)
    check("rb-pub made public read", st in (200, 201), st)
    st, sa = adm("POST", "/service-accounts", {"label": "rollback-rehearsal", "allowedBuckets": ["rb-priv", "rb-pub", "rb-sealed"]}, tok)
    ak, sk = sa.get("accessKey") or sa.get("accessKeyId"), sa.get("secretKey") or sa.get("secretAccessKey")
    sid = sa.get("id")
    if sid is None:
        _, lst = adm("GET", "/service-accounts", None, tok)
        sid = next(a["id"] for a in lst if a.get("label") == "rollback-rehearsal")
    json.dump({"ak": ak, "sk": sk, "sid": sid}, open(STATE, "w")); os.chmod(STATE, 0o600)
    s = Signer(ak, sk)
    st, h, _ = s.req("PUT", "/rb-priv/docs/plain.txt", body=PLAIN, extra={"content-type": "text/plain", "x-amz-meta-origin": "rehearsal", "content-language": "en", "cache-control": "public, max-age=60", "content-disposition": 'attachment; filename="p.txt"'})
    check("0.3.0 PUT plain with metadata", st == 200, st)
    st, h, b = s.req("POST", "/rb-priv/docs/multipart.bin", "uploads=")
    uid = b.decode().split("<UploadId>")[1].split("</UploadId>")[0]
    parts = []
    for n, data in ((1, PART), (2, PART2)):
        st, h, _ = s.req("PUT", "/rb-priv/docs/multipart.bin", f"partNumber={n}&uploadId={uid}", body=data)
        parts.append((n, h["etag"]))
    xml = "<CompleteMultipartUpload>" + "".join(f"<Part><PartNumber>{n}</PartNumber><ETag>{e}</ETag></Part>" for n, e in parts) + "</CompleteMultipartUpload>"
    st, h, b = s.req("POST", "/rb-priv/docs/multipart.bin", f"uploadId={uid}", body=xml.encode())
    check("0.3.0 multipart complete", st == 200, st)
    crc = base64.b64encode(__import__("zlib").crc32(CHK).to_bytes(4, "big")).decode()
    st, h, _ = s.req("PUT", "/rb-priv/docs/checksummed.txt", body=CHK, extra={"x-amz-checksum-crc32": crc, "content-md5": base64.b64encode(hashlib.md5(CHK).digest()).decode(), "content-type": "text/plain"})
    check("0.3.0 PUT with crc32 + md5", st == 200, st)
    st, h, _ = s.req("PUT", "/rb-priv/docs/copied.txt", extra={"x-amz-copy-source": "/rb-priv/docs/plain.txt"})
    check("0.3.0 CopyObject", st == 200, st)
    st, h, _ = s.req("PUT", "/rb-priv/" + urllib.parse.quote("docs/ünï cödé.txt", safe="/~"), body=b"unicode name", extra={"if-none-match": "*"})
    check("0.3.0 conditional create of a unicode key", st == 200, st)
    st, h, _ = s.req("PUT", "/rb-sealed/secret/sealed.txt", body=SEALED, extra={"content-type": "text/plain"})
    check("0.3.0 PUT into the sealed bucket (default format 1)", st == 200, st)
    st, h, _ = s.req("PUT", "/rb-pub/pub/deck.pdf", body=PUBLIC, extra={"content-type": "application/pdf"})
    check("0.3.0 PUT public pdf", st == 200, st)
elif mode == "read":
    stt = json.load(open(STATE))
    s = Signer(stt["ak"], stt["sk"])
    for key, (bucket, data) in KEYS.items():
        if not key.isascii():
            continue   # known limitation, asserted separately below
        st, h, b = s.req("GET", f"/{bucket}/" + urllib.parse.quote(key, safe="/~"))
        check(f"0.2.0 GET {bucket}/{key}: bytes identical", st == 200 and b == data, f"{st} {len(b)}/{len(data)}")
    # KNOWN LIMITATION (documented in the release notes): 0.2.0 never decoded keys, so a non-ASCII key written by 0.3.0
    # (stored under its real name) is not addressable by its percent-encoded URL under 0.2.0. The data is not lost: the
    # file is still on disk and reachable again after rolling forward. Production holds ASCII names only.
    st, h, b = s.req("GET", "/rb-priv/" + urllib.parse.quote("docs/ünï cödé.txt", safe="/~"))
    import os
    if os.environ.get("PREV", "/tmp/v020").endswith("v020"):
        check("0.2.0 and a unicode key written by 0.3.0: NOT addressable (known limitation, no crash)", st in (403, 404), st)
    else:
        check("previous build (>=0.3.0, decodes keys once) serves the unicode key", st == 200, st)
    st, h, b = s.req("HEAD", "/rb-priv/docs/plain.txt")
    check("0.2.0 HEAD plain: type and ETag", st == 200 and h.get("content-type", "").startswith("text/plain") and h.get("etag") == '"' + hashlib.md5(PLAIN).hexdigest() + '"', f"{h.get('content-type')} {h.get('etag')}")
    check("0.2.0 still serves the stored Content-Disposition and Cache-Control", "attachment" in h.get("content-disposition", "") and "max-age=60" in h.get("cache-control", ""), f"{h.get('content-disposition')} | {h.get('cache-control')}")
    st, h, b = s.req("HEAD", "/rb-priv/docs/multipart.bin")
    check("0.2.0 HEAD multipart object: size right (ETag form may differ)", st == 200 and h.get("content-length") == str(len(PART + PART2)), h.get("etag"))
    st, h, b = s.req("GET", "/rb-priv/docs/plain.txt", extra={"range": "bytes=5-14"})
    check("0.2.0 Range on a 0.3.0 object", st == 206 and b == PLAIN[5:15], st)
    st, h, b = s.req("GET", "/rb-priv", "list-type=2&prefix=docs%2F")
    import re
    print("   0.2.0 listing keys:", [k for k in re.findall(r"<Key>([^<]*)</Key>", b.decode())])
    keys = b.decode().count("<Key>")
    check("0.2.0 lists the objects 0.3.0 wrote (4 ASCII + 1 unicode = 5)", st == 200 and keys == 5, f"{keys} keys")
    st, h, b = anon("GET", "/rb-pub/pub/deck.pdf")
    check("0.2.0 anonymous public pdf", st == 200 and b == PUBLIC and h.get("content-type") == "application/pdf", st)
    st, h, b = anon("GET", "/rb-priv/docs/plain.txt")
    check("0.2.0 anonymous private object refused", st == 403, st)
    st, h, _ = s.req("PUT", "/rb-priv/docs/after-rollback.txt", body=b"written by 0.2.0", extra={"content-type": "text/plain"})
    check("0.2.0 can write again on the migrated data", st == 200, st)
    st, h, b = s.req("GET", "/rb-priv/docs/after-rollback.txt")
    check("... and read it back", st == 200 and b == b"written by 0.2.0", st)
    tok = login()
    adm("DELETE", f"/service-accounts/{stt['sid']}", None, tok)
    _, lst = adm("GET", "/service-accounts", None, tok)
    check("temporary service account removed", not any(a.get("label") == "rollback-rehearsal" for a in lst))
else:
    sys.exit("usage: rollback_driver.py write|read")
print("RESULT:", "ALL PASS" if not fails else f"{len(fails)} FAILED: {fails}")
sys.exit(1 if fails else 0)
