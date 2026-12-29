#!/usr/bin/env python3
"""Real-client interop checks against a scratch lv-s3 using boto3 with DEFAULT settings (default checksum behaviour).
Usage: interop_boto3.py <endpoint-url> [ca-bundle]   (credentials from the environment, sourced from creds.env; never printed)
Prints PASS/FAIL per check, exits non-zero on any failure."""
import hashlib, io, os, sys, time, base64, zlib
import boto3, botocore
from botocore.config import Config
from botocore.exceptions import ClientError

endpoint = sys.argv[1]
verify = sys.argv[2] if len(sys.argv) > 2 else True
cfg = Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1})
s3 = boto3.client("s3", endpoint_url=endpoint, config=cfg, region_name="us-east-1", verify=verify)
B = "interop-private"
res = []


def check(name, ok, extra=""):
    res.append(ok)
    print(("PASS " if ok else "FAIL ") + name + (f" :: {extra}" if extra else ""))


def expect_error(name, code, fn):
    try:
        fn()
        check(name, False, "no error raised")
    except ClientError as e:
        got = e.response["Error"]["Code"]
        check(name, got == code, got)


print("boto3", boto3.__version__, "botocore", botocore.__version__, "endpoint", endpoint)
data = os.urandom(300_000)
md5 = hashlib.md5(data).hexdigest()

# 1. default put (current SDKs: CRC32 checksum, aws-chunked trailer over TLS / header over plain HTTP)
r = s3.put_object(Bucket=B, Key="default/put.bin", Body=data)
check("put_object default settings", r["ResponseMetadata"]["HTTPStatusCode"] == 200)
check("ETag is md5 of payload", r["ETag"] == f'"{md5}"', r["ETag"])
check("server echoes checksum crc32", "ChecksumCRC32" in r, str(r.get("ChecksumCRC32")))
g = s3.get_object(Bucket=B, Key="default/put.bin", ChecksumMode="ENABLED")
body = g["Body"].read()
check("get_object byte-identical", body == data)
check("get_object returns stored crc32", g.get("ChecksumCRC32") == base64.b64encode(zlib.crc32(data).to_bytes(4, "big")).decode())

# 2. every checksum algorithm the SDK can request
for algo in ("CRC32", "CRC32C", "SHA1", "SHA256"):
    try:
        r = s3.put_object(Bucket=B, Key=f"default/{algo}.bin", Body=data, ChecksumAlgorithm=algo)
        check(f"put_object ChecksumAlgorithm={algo}", r["ResponseMetadata"]["HTTPStatusCode"] == 200 and f"Checksum{algo}" in r)
    except botocore.exceptions.MissingDependencyException as e:  # CRC32C needs the optional awscrt package in botocore
        print(f"SKIP put_object ChecksumAlgorithm={algo} :: client lacks awscrt ({type(e).__name__})")

# 3. corrupted upload must be refused (a wrong Content-MD5 is what a bit-flip on the wire looks like)
expect_error("wrong Content-MD5 -> BadDigest", "BadDigest",
             lambda: s3.put_object(Bucket=B, Key="default/bad.bin", Body=b"hello", ContentMD5=base64.b64encode(hashlib.md5(b"other").digest()).decode()))
try:
    s3.head_object(Bucket=B, Key="default/bad.bin")
    check("corrupted upload not stored", False)
except ClientError as e:
    check("corrupted upload not stored", e.response["Error"]["Code"] in ("404", "NoSuchKey", "NotFound"))

# 4. multipart (upload_file switches to multipart above the threshold) and ETag md5-N
from boto3.s3.transfer import TransferConfig
big = os.urandom(20 * 1024 * 1024)
tc = TransferConfig(multipart_threshold=8 * 1024 * 1024, multipart_chunksize=8 * 1024 * 1024)
s3.upload_fileobj(io.BytesIO(big), B, "default/multipart.bin", Config=tc)
h = s3.head_object(Bucket=B, Key="default/multipart.bin")
parts = [big[i:i + 8 * 1024 * 1024] for i in range(0, len(big), 8 * 1024 * 1024)]
expected = hashlib.md5(b"".join(hashlib.md5(p).digest() for p in parts)).hexdigest() + f"-{len(parts)}"
check("multipart ETag is md5-N like S3", h["ETag"] == f'"{expected}"', h["ETag"])
out = io.BytesIO()
s3.download_fileobj(B, "default/multipart.bin", out, Config=tc)
check("multipart download byte-identical", out.getvalue() == big)
# ranged read
rg = s3.get_object(Bucket=B, Key="default/multipart.bin", Range="bytes=1000-1999")["Body"].read()
check("ranged get", rg == big[1000:2000])

# 5. conditional write
try:
    s3.put_object(Bucket=B, Key="default/put.bin", Body=b"x", IfNoneMatch="*")
    check("If-None-Match:* on existing key -> 412", False, "no error")
except ClientError as e:
    check("If-None-Match:* on existing key -> 412", e.response["ResponseMetadata"]["HTTPStatusCode"] == 412, e.response["Error"]["Code"])

# 6. presigned URL honours its lifetime beyond the 15 minute window (signed now, valid 1 day)
import urllib.request, urllib.error, ssl
# boto3 signs presigned URLs with SigV2 for us-east-1 unless s3v4 is requested; lv-s3 implements SigV4 only (see scope-and-non-goals)
s3v4 = boto3.client("s3", endpoint_url=endpoint, region_name="us-east-1", verify=verify,
                    config=Config(signature_version="s3v4", s3={"addressing_style": "path"}))
url = s3v4.generate_presigned_url("get_object", Params={"Bucket": B, "Key": "default/put.bin"}, ExpiresIn=86400)
check("presigned URL is SigV4", "X-Amz-Algorithm=AWS4-HMAC-SHA256" in url)
v2 = s3.generate_presigned_url("get_object", Params={"Bucket": B, "Key": "default/put.bin"}, ExpiresIn=3600)
try:
    urllib.request.urlopen(v2, context=None if not isinstance(verify, str) else ssl.create_default_context(cafile=verify), timeout=30)
    check("SigV2 presigned URL is refused (SigV4 only)", False, "accepted")
except urllib.error.HTTPError as e:
    check("SigV2 presigned URL is refused (SigV4 only)", e.code == 403, str(e.code))
ctx = ssl.create_default_context(cafile=verify) if isinstance(verify, str) else None
with urllib.request.urlopen(url, context=ctx, timeout=30) as resp:
    check("presigned GET (ExpiresIn=86400)", resp.read() == data)

# 7. cleanup of what this script created
for k in [o["Key"] for o in s3.list_objects_v2(Bucket=B, Prefix="default/").get("Contents", [])]:
    s3.delete_object(Bucket=B, Key=k)

print(f"\n{sum(res)}/{len(res)} checks passed")
sys.exit(0 if all(res) else 1)
