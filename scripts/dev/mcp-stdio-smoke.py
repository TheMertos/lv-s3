#!/usr/bin/env python3
"""Raw JSON-RPC smoke over stdio: run inside the dev container (node + built dist). Prints tool count, checks stdout purity."""
import json, subprocess, os, sys, tempfile
d = tempfile.mkdtemp()
env = dict(os.environ, DATABASE_PATH=d+'/db.sqlite', STORAGE_ROOT=d+'/s', TYPEORM_SYNC='true', NODE_ENV='test',
  JWT_ACCESS_SECRET='smoke-access-secret-min-32-characters!', MASTER_ENCRYPTION_KEY='0123456789abcdef'*4,
  ADMIN_BOOTSTRAP_USERNAME='admin', ADMIN_BOOTSTRAP_PASSWORD='SmokeHarnessPassw0rd!Long', MIN_FREE_BYTES='0', MCP_STDIO_CLASS='admin')
os.makedirs(d+'/s')
p = subprocess.Popen(['node','dist/mcp-stdio.js'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
def rpc(m):
    p.stdin.write(json.dumps(m)+'\n'); p.stdin.flush()
    return json.loads(p.stdout.readline())
r = rpc({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}})
print('server', r['result']['serverInfo'])
p.stdin.write(json.dumps({"jsonrpc":"2.0","method":"notifications/initialized"})+'\n'); p.stdin.flush()
t = rpc({"jsonrpc":"2.0","id":2,"method":"tools/list"})['result']['tools']
print('tools', len(t))
c = rpc({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"bucket_create","arguments":{"bucket":"smoke-b"}}})
print('bucket_create', c['result']['content'][0]['text'][:120])
l = rpc({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"bucket_list","arguments":{}}})
print('bucket_list', l['result']['content'][0]['text'][:160])
blob = json.dumps(t)
for bad in ('secretKey','password','Bearer '):
    assert bad not in blob, bad
p.stdin.close(); p.wait(timeout=20)
print('exit', p.returncode)
