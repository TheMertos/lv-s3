#!/usr/bin/env node
/* Load, abuse, MCP, soak and crash generator for lv-s3 (loopback throwaway target only).
 * Usage: NODE_PATH=<backend>/node_modules node gen.cjs <phase> <target-name> [key=value ...]
 * It refuses to run against anything that is not 127.0.0.1 and writes results to $REPORT_DIR (default ./reports/load).
 * Secrets are read from the target's scratch env file and are never printed. */
'use strict';
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const aws4 = require('aws4');

const [phase, name, ...kv] = process.argv.slice(2);
const opt = Object.fromEntries(kv.map((x) => x.split('=')));
const LOADDIR = process.env.LOADDIR || '/root/.hermes/cache/scratch/lvs3-load';
const REPORT_DIR = process.env.REPORT_DIR || path.resolve('reports/load');
fs.mkdirSync(REPORT_DIR, { recursive: true });
const T = Object.fromEntries(
  fs.readFileSync(path.join(LOADDIR, name, 'target.env'), 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
if (T.LOAD_HOST !== '127.0.0.1') throw new Error('target is not loopback');
const S3P = +T.LOAD_S3_PORT, ADP = +T.LOAD_ADMIN_PORT, MCPP = +T.LOAD_MCP_PORT, C = T.LOAD_CONTAINER;
const outFile = path.join(REPORT_DIR, `${phase}-${name}.txt`);
fs.writeFileSync(outFile, '');
const log = (...a) => { const s = a.join(' '); console.log(s); fs.appendFileSync(outFile, s + '\n'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const pct = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const summary = (lat) => `n=${lat.length} p50=${pct(lat, 50).toFixed(1)}ms p95=${pct(lat, 95).toFixed(1)}ms p99=${pct(lat, 99).toFixed(1)}ms max=${Math.max(0, ...lat).toFixed(0)}ms`;

// ---- process facts of the container's node process (host /proc) ----
function nodePid() {
  const init = execFileSync('docker', ['inspect', '-f', '{{.State.Pid}}', C]).toString().trim();
  if (init === '0') return null;
  const kids = spawnSync('pgrep', ['-P', init]).stdout.toString().trim().split('\n').filter(Boolean);
  return kids[0] || init;
}
function facts() {
  try {
    const p = nodePid(); if (!p) return null;
    const st = fs.readFileSync(`/proc/${p}/status`, 'utf8');
    const rss = +/VmRSS:\s+(\d+)/.exec(st)[1] / 1024;
    const fds = fs.readdirSync(`/proc/${p}/fd`).length;
    const stat = fs.readFileSync(`/proc/${p}/stat`, 'utf8').split(' ');
    return { rssMiB: rss, fds, cpuTicks: +stat[13] + +stat[14] };
  } catch { return null; }
}
function sampler(everyMs = 2000) {
  const samples = []; let stop = false;
  (async () => { while (!stop) { const f = facts(); if (f) samples.push({ t: Date.now(), ...f }); await sleep(everyMs); } })();
  return { stop: () => { stop = true; return samples; } };
}
const dockerRestarts = () => +execFileSync('docker', ['inspect', '-f', '{{.RestartCount}}', C]).toString().trim();
const oomKilled = () => execFileSync('docker', ['inspect', '-f', '{{.State.OOMKilled}}', C]).toString().trim();
const logCount = (re) => { const o = spawnSync('docker', ['logs', C], { maxBuffer: 1 << 28 }); return ((o.stdout + '' + o.stderr).match(re) || []).length; };

// ---- HTTP plumbing ----
const agent = new http.Agent({ keepAlive: true, maxSockets: 1024 });
function raw(port, method, p, headers, body, { timeout = 60000, ag = agent } = {}) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const done = (r) => resolve({ ms: Number(process.hrtime.bigint() - t0) / 1e6, ...r });
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers, agent: ag, timeout }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (d) => { n += d.length; if (n < 8 << 20) chunks.push(d); });
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), bytes: n }));
      res.on('error', (e) => done({ status: 0, err: e.code || e.message }));
    });
    r.on('timeout', () => { r.destroy(); done({ status: 0, err: 'TIMEOUT' }); });
    r.on('error', (e) => done({ status: 0, err: e.code || e.message }));
    if (body) r.write(body);
    r.end();
  });
}
let AK, SK, JWT;
async function adminReq(method, p, body) {
  const b = body ? Buffer.from(JSON.stringify(body)) : undefined;
  const h = { 'content-type': 'application/json', ...(JWT ? { authorization: `Bearer ${JWT}` } : {}), ...(b ? { 'content-length': b.length } : {}) };
  const r = await raw(ADP, method, p, h, b);
  return { ...r, json: (() => { try { return JSON.parse(r.body.toString()); } catch { return null; } })() };
}
async function init() {
  const l = await adminReq('POST', '/auth/login', { username: 'admin', password: T.LOAD_ADMIN_PASSWORD });
  JWT = l.json.accessToken;
  const c = await adminReq('GET', '/auth/s3-credentials');
  AK = c.json.accessKey; SK = c.json.secretKey;
}
function sign(method, p, extra = {}, bodyHash) {
  const headers = { Host: `127.0.0.1:${S3P}`, 'X-Amz-Content-Sha256': bodyHash || 'UNSIGNED-PAYLOAD', ...extra };
  const o = { host: `127.0.0.1:${S3P}`, method, path: p, headers, service: 's3', region: 'us-east-1' };
  aws4.sign(o, { accessKeyId: AK, secretAccessKey: SK });
  delete o.headers.Host; delete o.headers.host;
  return o.headers;
}
function s3(method, p, { body, headers = {}, timeout } = {}) {
  const b = body ? Buffer.from(body) : undefined;
  const hh = { ...headers, ...(b ? { 'Content-Length': b.length } : {}) };
  return raw(S3P, method, p, sign(method, p, hh, b ? sha(b) : sha('')), b, { timeout });
}
async function ensureBucket(b) { const r = await s3('PUT', `/${b}`); if (![200, 409].includes(r.status)) throw new Error(`bucket ${b}: ${r.status}`); }

async function runLoad(conc, durSec, fn, { ramp = 0 } = {}) {
  const lat = []; const classes = {}; let ops = 0; const end = Date.now() + durSec * 1000;
  const worker = async (i) => {
    if (ramp) await sleep((i / conc) * ramp * 1000);
    while (Date.now() < end) {
      const r = await fn(i);
      ops++; lat.push(r.ms);
      const k = r.status ? String(r.status) : `ERR:${r.err}`; classes[k] = (classes[k] || 0) + 1;
    }
  };
  await Promise.all(Array.from({ length: conc }, (_, i) => worker(i)));
  const bad = Object.entries(classes).filter(([k]) => !k.startsWith('2') && k !== '404').reduce((a, [, v]) => a + v, 0);
  return { lat, classes, ops, rps: ops / durSec, errRate: bad / Math.max(1, ops) };
}
const rnd = (n) => crypto.randomBytes(n);
// deterministic stream: chunk i = 1 MiB base with the index in the first 8 bytes
const BASE = crypto.createHash('sha256').update('lvs3-load').digest();
const chunkCache = Buffer.alloc(1 << 20);
for (let i = 0; i < chunkCache.length; i += 32) BASE.copy(chunkCache, i);
const chunk = (i) => { const b = Buffer.from(chunkCache); b.writeBigUInt64BE(BigInt(i), 0); return b; };

function streamPut(p, nChunks, startChunk = 0, { headers = {}, abortAfter = 0 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now(); const h = crypto.createHash('sha256'); const md5 = crypto.createHash('md5');
    const len = nChunks * (1 << 20);
    const hd = sign('PUT', p, { 'Content-Length': len, 'Content-Type': 'application/octet-stream', ...headers });
    const r = http.request({ host: '127.0.0.1', port: S3P, method: 'PUT', path: p, headers: hd }, (res) => {
      const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - t0, sha: h.digest('hex'), md5: md5.digest('hex'), etag: res.headers.etag, body: Buffer.concat(c).toString() }));
    });
    r.on('error', (e) => resolve({ status: 0, err: e.code || e.message, ms: Date.now() - t0 }));
    let i = 0;
    const pump = () => {
      while (i < nChunks) {
        if (abortAfter && i >= abortAfter) { r.destroy(); return; }
        const b = chunk(startChunk + i); h.update(b); md5.update(b); i++;
        if (!r.write(b)) { r.once('drain', pump); return; }
      }
      r.end();
    };
    pump();
  });
}
async function streamGetHash(p, headers = {}) {
  return new Promise((resolve) => {
    const h = crypto.createHash('sha256'); let n = 0;
    const r = http.request({ host: '127.0.0.1', port: S3P, method: 'GET', path: p, headers: sign('GET', p, headers, sha('')) }, (res) => {
      res.on('data', (d) => { h.update(d); n += d.length; }); res.on('end', () => resolve({ status: res.statusCode, sha: h.digest('hex'), bytes: n }));
    });
    r.on('error', (e) => resolve({ status: 0, err: e.code }));
    r.end();
  });
}
const expectedSha = (nChunks, start = 0) => { const h = crypto.createHash('sha256'); for (let i = 0; i < nChunks; i++) h.update(chunk(start + i)); return h.digest('hex'); };

// ================= phases =================
const PHASES = {};

PHASES.baseline = async () => {
  await init(); await ensureBucket('load-b');
  const dur = +(opt.dur || 60), conc = +(opt.conc || 8);
  const objs = Array.from({ length: 300 }, (_, i) => ({ key: `seed/${i}`, data: rnd(1024 + (i % 64) * 1024) }));
  for (let i = 0; i < objs.length; i += 20) await Promise.all(objs.slice(i, i + 20).map((o) => s3('PUT', `/load-b/${o.key}`, { body: o.data })));
  const ops = {
    GET: (i) => s3('GET', `/load-b/seed/${i % 300}`),
    PUT: (i) => s3('PUT', `/load-b/put/${i}-${Date.now() % 1000}`, { body: objs[i % 300].data }),
    HEAD: (i) => s3('HEAD', `/load-b/seed/${i % 300}`),
    LIST: () => s3('GET', `/load-b?list-type=2&prefix=seed/&max-keys=100`),
  };
  for (const [n, fn] of Object.entries(ops)) {
    const s = sampler(); const r = await runLoad(conc, dur, fn); const f = s.stop();
    log(`${n} conc=${conc} dur=${dur}s rps=${r.rps.toFixed(0)} ${summary(r.lat)} errRate=${(r.errRate * 100).toFixed(2)}% classes=${JSON.stringify(r.classes)} rssMax=${Math.max(...f.map((x) => x.rssMiB)).toFixed(0)}MiB`);
  }
  // integrity: seed objects still correct
  let bad = 0; for (let i = 0; i < 300; i += 7) { const r = await s3('GET', `/load-b/seed/${i}`); if (sha(r.body) !== sha(objs[i].data)) bad++; }
  log(`integrity sample mismatches=${bad}`);
};

PHASES.large = async () => {
  await init(); await ensureBucket('load-big');
  const N = +(opt.mib || 96); const s = sampler(500);
  const put = await streamPut('/load-big/big.bin', N);
  if (put.status !== 200) log('PUT body:', (put.body || put.err || '').slice(0, 300));
  log(`PUT ${N}MiB status=${put.status} ${put.ms}ms (${(N / (put.ms / 1000)).toFixed(0)} MiB/s) etagMatchesMd5=${put.etag === `"${put.md5}"`}`);
  const g = await streamGetHash('/load-big/big.bin');
  log(`GET status=${g.status} bytes=${g.bytes} sha256Equal=${g.sha === put.sha}`);
  // ranges
  let rangeOk = 0, rangeN = 0;
  for (const [a, b] of [[0, 0], [10, 1999], [(1 << 20) - 5, (1 << 20) + 5], [N * (1 << 20) - 100, N * (1 << 20) - 1]]) {
    const r = await s3('GET', '/load-big/big.bin', { headers: { Range: `bytes=${a}-${b}` } });
    const ci = Math.floor(a / (1 << 20)), co = a % (1 << 20);
    const need = b - a + 1; const parts = []; let cur = a;
    while (cur <= b) { const k = Math.floor(cur / (1 << 20)); const off = cur % (1 << 20); const take = Math.min(b - cur + 1, (1 << 20) - off); parts.push(chunk(k).subarray(off, off + take)); cur += take; }
    rangeN++; if (r.status === 206 && Buffer.compare(r.body, Buffer.concat(parts)) === 0 && r.body.length === need) rangeOk++;
  }
  log(`Range requests exact: ${rangeOk}/${rangeN}`);
  const f = s.stop();
  log(`process RSS peak=${Math.max(...f.map((x) => x.rssMiB)).toFixed(0)}MiB fdMax=${Math.max(...f.map((x) => x.fds))} (limit in spec: 700MiB)`);
  const tmp = spawnSync('find', [T.LOAD_MOUNT, '-name', '*.tmp']).stdout.toString().trim().split('\n').filter(Boolean).length;
  log(`tmp files left: ${tmp}`);
};

PHASES.multipart = async () => {
  await init(); await ensureBucket('load-mp');
  const parts = +(opt.parts || 64); const mib = 5; const s = sampler(500);
  const init1 = await s3('POST', '/load-mp/mp.bin?uploads');
  const uploadId = /<UploadId>([^<]+)</.exec(init1.body.toString())[1];
  const etags = []; const h = crypto.createHash('sha256');
  for (let p = 1; p <= parts; p++) {
    const bufs = Array.from({ length: mib }, (_, k) => chunk((p - 1) * mib + k)); bufs.forEach((b) => h.update(b));
    const r = await s3('PUT', `/load-mp/mp.bin?partNumber=${p}&uploadId=${encodeURIComponent(uploadId)}`, { body: Buffer.concat(bufs) });
    if (r.status !== 200) throw new Error(`part ${p}: ${r.status}`);
    etags.push(r.headers.etag);
  }
  const xml = `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
  const c = await s3('POST', `/load-mp/mp.bin?uploadId=${encodeURIComponent(uploadId)}`, { body: xml });
  const g = await streamGetHash('/load-mp/mp.bin');
  log(`multipart ${parts}x${mib}MiB complete=${c.status} sha256Equal=${g.sha === h.digest('hex')} bytes=${g.bytes}`);
  const f = s.stop(); log(`RSS peak=${Math.max(...f.map((x) => x.rssMiB)).toFixed(0)}MiB`);
  const left = spawnSync('sh', ['-c', `find ${T.LOAD_MOUNT} -path '*multipart*' -type f | head -3 | wc -l; find ${T.LOAD_MOUNT} -name '*.tmp' | wc -l`]).stdout.toString().trim().split('\n');
  log(`part files left=${left[0]} tmp files left=${left[1]}`);
};

PHASES.ramp = async () => {
  await init(); await ensureBucket('load-r');
  const dur = +(opt.dur || 60); const levels = (opt.levels || '1,10,50,200,500').split(',').map(Number);
  const seed = Array.from({ length: 200 }, (_, i) => rnd(2048)); for (let i = 0; i < 200; i += 20) await Promise.all(seed.slice(i, i + 20).map((d, j) => s3('PUT', `/load-r/o/${i + j}`, { body: d })));
  const pre = facts(); log(`pre-test rss=${pre.rssMiB.toFixed(0)}MiB fds=${pre.fds}`);
  let knee = null;
  for (const conc of levels) {
    const busy0 = logCount(/SQLITE_BUSY|database is locked/g);
    const s = sampler(1000);
    // health latency as an event-loop lag proxy, measured while the load runs
    const hl = []; let hstop = false; (async () => { while (!hstop) { const r = await raw(ADP, 'GET', '/health/ready', {}); hl.push(r.ms); await sleep(250); } })();
    const r = await runLoad(conc, dur, (i) => {
      const x = Math.random(); const k = Math.floor(Math.random() * 200);
      if (x < 0.7) return s3('GET', `/load-r/o/${k}`);
      if (x < 0.9) return s3('PUT', `/load-r/w/${i}-${k}`, { body: seed[k] });
      if (x < 0.95) return s3('HEAD', `/load-r/o/${k}`);
      return s3('GET', '/load-r?list-type=2&prefix=o/&max-keys=50');
    }, { ramp: Math.min(5, dur / 4) });
    hstop = true; const f = s.stop();
    const resets = (r.classes['ERR:ECONNRESET'] || 0) + (r.classes['ERR:ECONNREFUSED'] || 0) + (r.classes['ERR:TIMEOUT'] || 0) + (r.classes['ERR:socket hang up'] || 0);
    const p99 = pct(r.lat, 99);
    if (!knee && (p99 > 2000 || r.errRate > 0.01)) knee = conc;
    log(`conc=${conc} rps=${r.rps.toFixed(0)} ${summary(r.lat)} errRate=${(r.errRate * 100).toFixed(2)}% resetsOrTimeouts=${resets} classes=${JSON.stringify(r.classes)} rssMax=${Math.max(...f.map((x) => x.rssMiB)).toFixed(0)}MiB fdMax=${Math.max(...f.map((x) => x.fds))} healthLatency p99=${pct(hl, 99).toFixed(0)}ms sqliteBusy=${logCount(/SQLITE_BUSY|database is locked/g) - busy0}`);
  }
  log(`knee (lowest concurrency with p99>2s or errors>1%): ${knee ?? 'not reached up to ' + levels[levels.length - 1]}`);
  log(`restarts=${dockerRestarts()} oomKilled=${oomKilled()}`);
  await sleep(60000); await sleep(1000);
  const post = facts(); log(`60 s after load: rss=${post.rssMiB.toFixed(0)}MiB (pre ${pre.rssMiB.toFixed(0)}) fds=${post.fds} (pre ${pre.fds})`);
};


// ---- abuse ----
PHASES.slow = async () => {
  await init();
  const N = +(opt.n || 2000), holdSec = +(opt.hold || 120);
  const base = facts(); log(`baseline fds=${base.fds} rss=${base.rssMiB.toFixed(0)}MiB`);
  // 1. slowloris: N connections, one header byte every 10 s
  const socks = []; let closedByServer = 0;
  for (let i = 0; i < N; i++) {
    const s = net.connect(S3P, '127.0.0.1'); s.on('error', () => {}); s.on('close', () => { closedByServer++; });
    s.write('GET /load-b HTTP/1.1\r\nHost: x\r\nX-a: '); socks.push(s);
    if (i % 200 === 199) await sleep(50);
  }
  const iv = setInterval(() => socks.forEach((s) => !s.destroyed && s.write('b')), 10000);
  const hl = []; const t0 = Date.now(); let nonOk = 0;
  while (Date.now() - t0 < holdSec * 1000) { const r = await raw(S3P, 'GET', '/health/ready', {}); hl.push(r.ms); if (r.status !== 200) nonOk++; await sleep(500); }
  const mid = facts();
  log(`SLOWLORIS ${N} conns held ${holdSec}s: health ${summary(hl)} non200=${nonOk} fds during=${mid.fds} closedByServerSoFar=${closedByServer}`);
  clearInterval(iv); socks.forEach((s) => s.destroy());
  await sleep(60000); const after = facts(); log(`60 s after the attack: fds=${after.fds} (baseline ${base.fds}) rss=${after.rssMiB.toFixed(0)}MiB`);
  // 2. half-open: connect, send nothing
  const ho = []; let hoClosed = 0;
  for (let i = 0; i < N; i++) { const s = net.connect(S3P, '127.0.0.1'); s.on('error', () => {}); s.on('close', () => hoClosed++); ho.push(s); if (i % 200 === 199) await sleep(50); }
  const h2 = []; const t1 = Date.now(); while (Date.now() - t1 < 60000) { const r = await raw(S3P, 'GET', '/health/ready', {}); h2.push(r.ms); await sleep(500); }
  log(`HALF-OPEN ${N} conns 60s: health ${summary(h2)} closedByServer=${hoClosed}/${N}`);
  ho.forEach((s) => s.destroy()); await sleep(10000);
  // 3. 1 MiB header block
  const r = await new Promise((res) => { const s = net.connect(S3P, '127.0.0.1'); let out = ''; s.on('data', (d) => (out += d)); s.on('error', () => res('connection error/closed')); s.on('close', () => res(out.split('\r\n')[0] || 'closed without reply')); s.write(`GET / HTTP/1.1\r\nHost: x\r\nX-Big: ${'a'.repeat(1 << 20)}\r\n\r\n`); });
  log(`1 MiB HEADER: ${r}`);
  const end = facts(); log(`final fds=${end.fds} rss=${end.rssMiB.toFixed(0)}MiB restarts=${dockerRestarts()} alive=${(await raw(S3P, 'GET', '/health/ready', {})).status}`);
};

PHASES.aborts = async () => {
  await init(); await ensureBucket('load-ab');
  const N = +(opt.n || 10000); const base = facts(); let done = 0;
  const one = (i) => new Promise((resolve) => {
    const total = 200000; const p = `/load-ab/abort-${i}`;
    const hd = sign('PUT', p, { 'Content-Length': total, 'Content-Type': 'application/octet-stream' });
    const r = http.request({ host: '127.0.0.1', port: S3P, method: 'PUT', path: p, headers: hd, agent: false });
    r.on('error', () => resolve()); r.on('close', () => resolve()); r.on('response', () => resolve());
    const part = Math.floor(total * (0.1 + Math.random() * 0.8));
    r.write(rnd(part), () => { setTimeout(() => { r.destroy(); resolve(); }, Math.random() * 20); });
  });
  const q = Array.from({ length: N }, (_, i) => i); const workers = Array.from({ length: 50 }, async () => { while (q.length) { await one(q.pop()); done++; } });
  await Promise.all(workers); await sleep(10000);
  const tmp = spawnSync('sh', ['-c', `find ${T.LOAD_MOUNT} -name '*.tmp' | wc -l`]).stdout.toString().trim();
  const list = await s3('GET', '/load-ab?list-type=2&prefix=abort-&max-keys=1000');
  const visible = (list.body.toString().match(/<Key>/g) || []).length;
  const f = facts();
  log(`${N} aborted PUTs: tmp files on disk=${tmp} visible partial objects=${visible} fds=${f.fds} (baseline ${base.fds}) rss=${f.rssMiB.toFixed(0)}MiB`);
};

PHASES.many = async () => {
  await init(); await ensureBucket('load-many');
  const tiny = +(opt.tiny || 20000), total = +(opt.total || 100000);
  const hashes = new Map(); const mk = (i) => Buffer.from(`object ${i} ${'x'.repeat(1000)}`);
  let fail = 0; const t0 = Date.now(); const q = Array.from({ length: tiny }, (_, i) => i);
  await Promise.all(Array.from({ length: 16 }, async () => { while (q.length) { const i = q.pop(); const b = mk(i); hashes.set(i, sha(b)); const r = await s3('PUT', `/load-many/tiny/${String(i).padStart(6, '0')}`, { body: b }); if (r.status !== 200) fail++; } }));
  log(`20k tiny objects: write errors=${fail} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  let bad = 0, miss = 0; const q2 = [...hashes.keys()];
  await Promise.all(Array.from({ length: 16 }, async () => { while (q2.length) { const i = q2.pop(); const r = await s3('GET', `/load-many/tiny/${String(i).padStart(6, '0')}`); if (r.status !== 200) miss++; else if (sha(r.body) !== hashes.get(i)) bad++; } }));
  log(`readback of ${tiny}: missing=${miss} sha mismatches=${bad}`);
  const t1 = Date.now(); const q3 = Array.from({ length: total - tiny }, (_, i) => i); let fail2 = 0;
  await Promise.all(Array.from({ length: 32 }, async () => { while (q3.length) { const i = q3.pop(); const r = await s3('PUT', `/load-many/bulk/${String(i).padStart(6, '0')}`, { body: Buffer.from('k') }); if (r.status !== 200) fail2++; } }));
  log(`bulk create to ${total} keys: errors=${fail2} in ${((Date.now() - t1) / 1000).toFixed(0)}s`);
  const s = sampler(1000); let tok = ''; const keys = []; const pageMs = []; let pages = 0;
  for (;;) {
    const r = await s3('GET', `/load-many?list-type=2&max-keys=1000${tok ? '&continuation-token=' + encodeURIComponent(tok) : ''}`); pageMs.push(r.ms); pages++;
    const x = r.body.toString(); for (const m of x.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1]);
    const nt = /<NextContinuationToken>([^<]+)</.exec(x); if (!nt) break; tok = nt[1].replace(/&amp;/g, '&');
  }
  const f = s.stop();
  const distinct = new Set(keys).size; const sorted = keys.every((k, i) => i === 0 || keys[i - 1] < k);
  log(`LIST ${total} keys, max-keys=1000: pages=${pages} keys=${keys.length} distinct=${distinct} sorted=${sorted} page ${summary(pageMs)} rssMax=${Math.max(...f.map((x) => x.rssMiB)).toFixed(0)}MiB`);
};

PHASES.diskfull = async () => {
  await init(); await ensureBucket('load-df');
  const objs = []; let status = 200, i = 0; const t0 = Date.now(); let first503 = null; const codes = {};
  while (Date.now() - t0 < 120000 && i < 400) {
    const r = await streamPut(`/load-df/o-${i}`, 8, i * 8); codes[r.status] = (codes[r.status] || 0) + 1;
    if (r.status === 200) objs.push({ key: `o-${i}`, sha: r.sha }); else { first503 ??= r; if (codes[r.status] >= 3) break; }
    i++;
  }
  log(`filled: ${objs.length} objects of 8 MiB stored; response codes=${JSON.stringify(codes)}; first failure: status=${first503?.status} retryAfter=${first503 ? 'see body' : '-'} body=${(first503?.body || '').replace(/\s+/g, ' ').slice(0, 160)}`);
  let bad = 0; for (const o of objs.slice(0, 12)) { const g = await streamGetHash(`/load-df/${o.key}`); if (g.sha !== o.sha) bad++; }
  const ready = await raw(ADP, 'GET', '/health/ready', {}); const readyS3 = await raw(S3P, 'GET', '/health/ready', {});
  log(`existing objects verified (12): mismatches=${bad}; /health/ready admin=${ready.status} s3=${readyS3.status}`);
  const tmpLeft = spawnSync('sh', ['-c', `find ${T.LOAD_MOUNT} -name '*.tmp' | wc -l`]).stdout.toString().trim(); log(`tmp files after failures: ${tmpLeft}`);
  for (const o of objs.slice(-6)) await s3('DELETE', `/load-df/${o.key}`);
  await sleep(2000);
  const after = await streamPut('/load-df/after-free', 4, 9000); const rdy = await raw(S3P, 'GET', '/health/ready', {});
  log(`after freeing 48 MiB: write status=${after.status}; /health/ready s3=${rdy.status}; restarts=${dockerRestarts()}`);
};

PHASES.spoof = async () => {
  await init(); await ensureBucket('load-sp');
  const limit = +(opt.limit || 100); const mode = opt.mode || 'untrusted';
  const hit = (xff) => raw(S3P, 'GET', '/load-sp?list-type=2&max-keys=1', sign('GET', '/load-sp?list-type=2&max-keys=1', { 'X-Forwarded-For': xff }, sha('')));
  const count = (rs) => rs.reduce((a, r) => { const k = String(r.status); a[k] = (a[k] || 0) + 1; return a; }, {});
  if (mode === 'untrusted') {
    const rs = []; const q = Array.from({ length: 5000 }, (_, i) => i);
    await Promise.all(Array.from({ length: 20 }, async () => { while (q.length) { const i = q.pop(); rs.push(await hit(`10.${i % 250}.${(i >> 8) % 250}.${i % 200 + 1}`)); } }));
    const c = count(rs); const lim = (c['429'] || 0) + (c['503'] || 0);
    log(`untrusted proxy, 5000 requests with changing X-Forwarded-For, limit ${limit}/window: ${JSON.stringify(c)}; throttled=${lim}; required>=${Math.floor((5000 - limit) * 0.8)} => ${lim >= (5000 - limit) * 0.8 ? 'PASS' : 'FAIL'}`);
  } else if (mode === 'hop1') {
    const rs = []; const q = Array.from({ length: 2000 }, (_, i) => i);
    await Promise.all(Array.from({ length: 20 }, async () => { while (q.length) { const i = q.pop(); rs.push(await hit(`6.6.${i % 250}.${i % 200 + 1}, 203.0.113.7`)); } }));
    const c = count(rs); log(`1 trusted hop, forged prefixes + one appended address: ${JSON.stringify(c)}; throttled=${(c['429'] || 0) + (c['503'] || 0)} (expected: counted against the appended address, so ~${2000 - limit})`);
    await sleep(65000);
    const rs2 = []; const q2 = Array.from({ length: 200 * 10 }, (_, i) => i);
    await Promise.all(Array.from({ length: 20 }, async () => { while (q2.length) { const i = q2.pop(); rs2.push(await hit(`198.51.100.${i % 200 + 1}`)); } }));
    const c2 = count(rs2); log(`200 distinct real addresses x 10 requests: ${JSON.stringify(c2)}; throttled=${(c2['429'] || 0) + (c2['503'] || 0)} (expected 0)`);
  }
};

const target = PHASES[phase];
if (!target) { console.error('phases:', Object.keys(PHASES).join(' ')); process.exit(2); }
target().then(() => { log('DONE'); process.exit(0); }).catch((e) => { log('FAILED', e.stack || e.message); process.exit(1); });
module.exports = { PHASES };
