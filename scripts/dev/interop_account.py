#!/usr/bin/env python3
"""Interop test account helper for a scratch lv-s3 (admin API on 127.0.0.1:<admin>).
  interop_account.py create <scratch-dir> [admin-url]   -> writes <scratch>/creds.env (mode 600): AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY, creates buckets
  interop_account.py delete <scratch-dir> [admin-url]   -> deletes the service account again and removes creds.env
Nothing secret is ever printed."""
import json, os, sys, urllib.request

cmd, scratch = sys.argv[1], sys.argv[2]
admin = sys.argv[3] if len(sys.argv) > 3 else "http://127.0.0.1:19001"
pw_file = os.path.join(scratch, "admin.pw")
creds_file = os.path.join(scratch, "creds.env")
state_file = os.path.join(scratch, "account.json")


def call(method, path, token=None, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(admin + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:200]


def login():
    pw = open(pw_file).read()
    st, j = call("POST", "/auth/login", body={"username": "admin", "password": pw})
    assert st in (200, 201), f"login failed {st}"
    return j["accessToken"]


if cmd == "create":
    tok = login()
    st, j = call("POST", "/service-accounts", tok, {"label": "interop-temp"})
    assert st in (200, 201), f"create failed {st} {j}"
    ak = j.get("accessKey") or j.get("accessKeyId")
    sk = j.get("secretKey") or j.get("secretAccessKey")
    assert ak and sk, f"unexpected response keys: {list(j)}"
    fd = os.open(creds_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(f"export AWS_ACCESS_KEY_ID={ak}\nexport AWS_SECRET_ACCESS_KEY={sk}\n")
    # the create response does not reliably carry the numeric id: look the account up by its label
    st, lst = call("GET", "/service-accounts", tok)
    mine = [a for a in lst if a.get("label") == "interop-temp" and a.get("accessKey") == ak]
    assert mine, "created account not found in the list"
    json.dump({"id": mine[0]["id"]}, open(state_file, "w"))
    for name, public in (("interop-private", False), ("interop-public", True)):
        st, _ = call("POST", "/buckets", tok, {"name": name})
        assert st in (200, 201, 409), f"bucket {name} {st}"
        if public:
            call("PUT", f"/buckets/{name}/visibility", tok, {"publicRead": True})
    print("account created; credentials written to", creds_file, "(mode 600, not shown)")
elif cmd == "delete":
    tok = login()
    sid = json.load(open(state_file))["id"]
    assert isinstance(sid, int), f"no numeric account id recorded ({sid!r})"
    st, _ = call("DELETE", f"/service-accounts/{sid}", tok)
    print("delete account:", st)
    st, lst = call("GET", "/service-accounts", tok)
    left = [a["label"] for a in lst if a.get("label") == "interop-temp"]
    print("temporary accounts left:", len(left))
    for f in (creds_file, state_file):
        if os.path.exists(f):
            os.remove(f)
else:
    sys.exit("usage: create|delete")
