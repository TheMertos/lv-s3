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
  if (opt.only !== 'halfopen') {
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
  }
  // 2. half-open: connect, send nothing
  const ho = []; let hoClosed = 0;
  for (let i = 0; i < N; i++) { const s = net.connect(S3P, '127.0.0.1'); s.on('error', () => {}); s.on('close', () => hoClosed++); ho.push(s); if (i % 200 === 199) await sleep(50); }
  const h2 = []; const t1 = Date.now(); while (Date.now() - t1 < 60000) { const r = await raw(S3P, 'GET', '/health/ready', {}); h2.push(r.ms); await sleep(500); }
  log(`HALF-OPEN ${N} conns 60s: health ${summary(h2)} closedByServer=${hoClosed}/${N} fdsAtEnd=${facts().fds}`);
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


// ---- MCP ----
const mcpTokens = () => Object.fromEntries(T.LOAD_MCP_TOKENS.split(';').map((x) => { const [id, k, t] = x.split(':'); return [k, { id, token: t }]; }));
const rpc = (token, body, { port = MCPP, headers = {}, timeout = 60000, ag } = {}) => {
  const b = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return raw(port, 'POST', '/mcp', { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'content-length': b.length, ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, b, { timeout, ag });
};
const toolCall = (token, name, args = {}, id = 1) => rpc(token, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const toolBody = (r) => { try { const j = JSON.parse(r.body.toString()); return JSON.parse(j.result.content[0].text); } catch { return null; } };
const cpuPct = async (fn) => { const a = facts(); const t0 = Date.now(); const out = await fn(); const b = facts(); return { out, cpu: (((b.cpuTicks - a.cpuTicks) / 100) / ((Date.now() - t0) / 1000)) * 100 }; };

PHASES.mcpsessions = async () => {
  await init(); await ensureBucket('load-r'); const tk = mcpTokens();
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const N = +(opt.n || 100), dur = +(opt.dur || 60); const base = facts(); const s = sampler(1000);
  const clients = []; let initFail = 0;
  for (let i = 0; i < N; i++) { try { const c = new Client({ name: `s${i}`, version: '1' }); await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${MCPP}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tk.read.token}` } } })); clients.push(c); } catch { initFail++; } }
  const lat = []; const latExec = []; const errs = {}; let ops = 0; const end = Date.now() + dur * 1000;
  await Promise.all(clients.map(async (c, i) => { while (Date.now() < end) { for (const [n, a] of [['bucket_list', {}], ['object_list', { bucket: 'load-r', prefix: 'o/', limit: 50 }]]) { const t0 = Date.now(); try { const r = await c.callTool({ name: n, arguments: a }); if (r.isError) { const k = JSON.parse(r.content[0].text).error.code; errs[k] = (errs[k] || 0) + 1; } else latExec.push(Date.now() - t0); } catch (e) { errs[e.code || e.message.slice(0, 40)] = (errs[e.code || e.message.slice(0, 40)] || 0) + 1; } lat.push(Date.now() - t0); ops++; } } }));
  await Promise.all(clients.map((c) => c.close().catch(() => {}))); const f = s.stop(); await sleep(5000);
  log(`MCP ${N} sessions x ${dur}s: initFailures=${initFail} calls=${ops} (${(ops / dur).toFixed(0)}/s) all ${summary(lat)}; executed (not rate_limited) ${summary(latExec)} errorsByCode=${JSON.stringify(errs)} rssMax=${Math.max(...f.map((x) => x.rssMiB)).toFixed(0)}MiB fds before=${base.fds} after=${facts().fds}`);
};

PHASES.mcpflood = async () => {
  const tk = mcpTokens(); const total = +(opt.total || 5000);
  const lim = (await raw(MCPP, 'GET', '/x', {})).status; // unauthenticated probe, expected 401
  const res = { ok: 0, limited: 0, other: {} }; const q = Array.from({ length: total }, (_, i) => i); const t0 = Date.now();
  const { cpu } = await cpuPct(async () => { await Promise.all(Array.from({ length: 50 }, async () => { while (q.length) { q.pop(); const r = await toolCall(tk.read.token, 'health'); const b = toolBody(r); if (b && b.ok !== undefined) res.ok++; else if (b?.error?.code === 'rate_limited') res.limited++; else res.other[r.status] = (res.other[r.status] || 0) + 1; } })); });
  log(`unauthenticated probe=${lim}; ${total} calls in ${((Date.now() - t0) / 1000).toFixed(1)}s by one token: executed=${res.ok} rate_limited=${res.limited} other=${JSON.stringify(res.other)} serverCPU=${cpu.toFixed(0)}% of one core (limit configured: ${opt.limit || '120'}/min)`);
};

PHASES.mcphuge = async () => {
  const tk = mcpTokens(); const base = facts();
  const big = Buffer.alloc(50 << 20, 97); const r1 = await rpc(tk.read.token, Buffer.concat([Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"health","arguments":{"x":"'), big, Buffer.from('"}}}')]));
  const deep = '['.repeat(10000) + ']'.repeat(10000); const r2 = await rpc(tk.read.token, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"health","arguments":{"a":${deep}}}}`);
  const arr = '[' + '0,'.repeat(100000) + '0]'; const r3 = await rpc(tk.read.token, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"health","arguments":{"a":${arr}}}}`);
  const r4 = await toolCall(tk.admin.token, 'object_put_text', { bucket: 'load-r', key: 'x', text: 'y'.repeat(900000) });
  const f = facts(); await sleep(3000); const alive = (await rpc(tk.read.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status;
  log(`50 MiB body: status=${r1.status || r1.err}; 10000-level nesting: status=${r2.status} body=${r2.body?.toString().slice(0, 80)}; 100000-element array: status=${r3.status} code=${toolBody(r3)?.error?.code}; 900 KB text put: status=${r4.status} code=${toolBody(r4)?.error?.code}; rss ${base.rssMiB.toFixed(0)} -> ${f.rssMiB.toFixed(0)} MiB (growth ${(f.rssMiB - base.rssMiB).toFixed(0)}, limit 50); alive=${alive}`);
};

PHASES.mcpapprovals = async () => {
  const tk = mcpTokens(); const n = +(opt.n || 10000); const base = facts(); const codes = {};
  await init(); await ensureBucket('load-apr');
  const q = Array.from({ length: n }, (_, i) => i); const t0 = Date.now();
  await Promise.all(Array.from({ length: 20 }, async () => { while (q.length) { q.pop(); const r = await toolCall(tk.admin.token, 'bucket_delete_prepare', { bucket: 'load-apr' }); const b = toolBody(r); const k = b?.approvalId ? 'ok' : b?.error?.code || `http${r.status}`; codes[k] = (codes[k] || 0) + 1; } }));
  const rows = spawnSync('docker', ['exec', C, 'node', '-e', "const s=require('sqlite3');new s.Database('/data/lv-s3.db').get('select count(*) c from mcp_approvals',(e,r)=>console.log(e?'err':r.c))"]).stdout.toString().trim();
  const f = facts(); log(`${n} bucket_delete_prepare in ${((Date.now() - t0) / 1000).toFixed(0)}s: ${JSON.stringify(codes)}; mcp_approvals rows=${rows} (cap per token ${opt.cap || 20}); rss ${base.rssMiB.toFixed(0)} -> ${f.rssMiB.toFixed(0)} MiB`);
};

PHASES.mcpbig = async () => {
  const tk = mcpTokens(); const t = async (name, args, tok = tk.admin.token) => { const t0 = Date.now(); const r = await toolCall(tok, name, args); return { ms: Date.now() - t0, b: toolBody(r), status: r.status }; };
  const l = await t('object_list', { bucket: 'load-many', limit: 500 }); const u = await t('usage', {}); const p = await t('object_delete_prepare', { bucket: 'load-many', prefix: 'bulk/' });
  log(`object_list(limit 500): ${l.ms} ms, keys=${l.b?.objects?.length ?? l.b?.items?.length ?? JSON.stringify(Object.keys(l.b || {}))}; usage: ${u.ms} ms ${JSON.stringify(u.b).slice(0, 160)}; object_delete_prepare on 80000 objects: ${p.ms} ms -> ${p.b?.error?.code || 'APPROVAL ISSUED'}`);
};

PHASES.mcpidle = async () => {
  const base = facts(); const N = +(opt.n || 500); let closedPartial = 0, closedSilent = 0; const socks = []; const replies = {};
  for (let i = 0; i < N; i++) { const s = net.connect(MCPP, '127.0.0.1'); s.on('error', () => {}); s.on('data', (d) => { const l = d.toString().split('\r\n')[0]; replies[l] = (replies[l] || 0) + 1; }); s.on('close', () => closedPartial++); s.write('POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n'); socks.push(s); }
  for (let i = 0; i < N; i++) { const s = net.connect(MCPP, '127.0.0.1'); s.on('error', () => {}); s.on('close', () => closedSilent++); socks.push(s); }
  await sleep(1000); const during = facts().fds;
  for (const t of [20, 45, 70]) { await sleep(((t === 20 ? 19 : 25)) * 1000); log(`t=${t}s: partial-request connections closed=${closedPartial}/${N}, silent connections closed=${closedSilent}/${N}, fds=${facts().fds}`); }
  log(`${N} partial + ${N} silent connections: fds baseline=${base.fds} during=${during}; server replies to partial requests=${JSON.stringify(replies)}`);
  socks.forEach((s) => s.destroy()); await sleep(2000);
};

PHASES.mcpauth = async () => {
  const tk = mcpTokens(); const total = +(opt.total || 20000); const c = {}; const q = Array.from({ length: total }, (_, i) => i); const t0 = Date.now();
  const { cpu } = await cpuPct(async () => { await Promise.all(Array.from({ length: 50 }, async () => { while (q.length) { const i = q.pop(); const r = await rpc(`wrong-${i}-${'x'.repeat(30)}`, { jsonrpc: '2.0', id: 1, method: 'ping' }); c[r.status || r.err] = (c[r.status || r.err] || 0) + 1; } })); });
  log(`${total} wrong-token requests in ${((Date.now() - t0) / 1000).toFixed(1)}s from one address: ${JSON.stringify(c)}; serverCPU=${cpu.toFixed(0)}% of one core`);
  const v = await rpc(tk.read.token, { jsonrpc: '2.0', id: 1, method: 'ping' }); log(`valid token from the same (locked) address: ${v.status} (expected 429: the lockout is per address; the docker port mapping makes every client look like one address, so the cross-address case is proven by backend/src/modules/mcp/http-listener.spec.ts and not here)`);
};

// ---- soak and crash ----
PHASES.soak = async () => {
  await init(); await ensureBucket('load-soak'); const tk = mcpTokens();
  const mins = +(opt.mins || 30), rate = +(opt.rate || 150), conc = 16;
  const seed = Array.from({ length: 100 }, () => rnd(4096)); for (let i = 0; i < 100; i++) await s3('PUT', `/load-soak/o/${i}`, { body: seed[i] });
  const end = Date.now() + mins * 60000; const win = []; const samples = []; const errs = {}; let ops = 0, bad = 0;
  const per = (conc / rate) * 1000;
  const wk = async (i) => { while (Date.now() < end) { const t0 = Date.now(); const k = Math.floor(Math.random() * 100); const x = Math.random(); const r = x < 0.7 ? await s3('GET', `/load-soak/o/${k}`) : x < 0.9 ? await s3('PUT', `/load-soak/w/${i}-${k}`, { body: seed[k] }) : x < 0.95 ? await s3('HEAD', `/load-soak/o/${k}`) : await s3('GET', '/load-soak?list-type=2&prefix=o/&max-keys=20'); ops++; win.push(r.ms); if (r.status >= 400 && r.status !== 404) { bad++; errs[r.status] = (errs[r.status] || 0) + 1; } const wait = per - (Date.now() - t0); if (wait > 0) await sleep(wait); } };
  const mcpw = (async () => { while (Date.now() < end) { await toolCall(tk.read.token, 'bucket_list'); await sleep(2000); } })();
  const smp = (async () => { while (Date.now() < end) { await sleep(10000); const f = facts(); const l = win.splice(0); samples.push({ t: (Date.now() - (end - mins * 60000)) / 1000, rss: f.rssMiB, fds: f.fds, p99: pct(l, 99), rps: l.length / 10 }); } })();
  await Promise.all([...Array.from({ length: conc }, (_, i) => wk(i)), mcpw, smp]);
  const slope = (xs, ys) => { const n = xs.length, mx = xs.reduce((a, b) => a + b) / n, my = ys.reduce((a, b) => a + b) / n; return xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / xs.reduce((a, x) => a + (x - mx) ** 2, 0); };
  const xs = samples.map((x) => x.t / 3600);
  log(`SOAK ${mins} min at ~${rate} req/s (about half of the ~300 req/s saturation), ${samples.length} samples every 10 s`);
  log(`ops=${ops} errors(>=400 except 404)=${bad} ${JSON.stringify(errs)}`);
  log(`RSS: first=${samples[0].rss.toFixed(0)} MiB last=${samples.at(-1).rss.toFixed(0)} MiB max=${Math.max(...samples.map((x) => x.rss)).toFixed(0)} MiB slope=${slope(xs, samples.map((x) => x.rss)).toFixed(1)} MiB/hour`);
  log(`fds: first=${samples[0].fds} last=${samples.at(-1).fds} max=${Math.max(...samples.map((x) => x.fds))} slope=${slope(xs, samples.map((x) => x.fds)).toFixed(2)}/hour`);
  const k = Math.max(1, Math.floor(samples.length / 10)); const m = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  log(`p99 first 10% mean=${m(samples.slice(0, k).map((x) => x.p99)).toFixed(1)} ms, last 10% mean=${m(samples.slice(-k).map((x) => x.p99)).toFixed(1)} ms; restarts=${dockerRestarts()}`);
  fs.writeFileSync(path.join(REPORT_DIR, `soak-samples-${name}.json`), JSON.stringify(samples));
};

PHASES.crash = async () => {
  await init(); await ensureBucket('load-cr'); const mode = opt.mode || 'term'; const n = 8, mib = +(opt.mib || 64);
  const ups = Array.from({ length: n }, (_, i) => streamPut(`/load-cr/${mode}-${i}`, mib, i * 1000));
  await sleep(+(opt.after || 700)); const t0 = Date.now();
  spawnSync('docker', ['kill', '-s', mode === 'term' ? 'TERM' : 'KILL', C]);
  const res = await Promise.all(ups);
  const stopMs = (() => { for (let i = 0; i < 120; i++) { if (spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', C]).stdout.toString().trim() === 'false') return Date.now() - t0; spawnSync('sleep', ['0.5']); } return -1; })();
  log(`${mode.toUpperCase()} during ${n} concurrent ${mib} MiB uploads: container stopped after ${stopMs} ms; upload results=${JSON.stringify(res.map((r) => r.status || r.err))}`);
  const tmpBefore = spawnSync('sh', ['-c', `find ${T.LOAD_MOUNT} -name '*.tmp' | wc -l`]).stdout.toString().trim();
  spawnSync('docker', ['start', C]); for (let i = 0; i < 90; i++) { if ((await raw(ADP, 'GET', '/health/ready', {})).status === 200) break; await sleep(1000); }
  await init(); let good = 0, absent = 0, wrong = 0, lostAck = 0;
  for (let i = 0; i < n; i++) { const g = await streamGetHash(`/load-cr/${mode}-${i}`); if (g.status === 404) absent++; else if (g.status === 200 && g.sha === expectedSha(mib, i * 1000)) { good++; if (res[i].status !== 200) lostAck++; } else wrong++; }
  const lst = await s3('GET', `/load-cr?list-type=2&prefix=${mode}-&max-keys=100`); const listed = (lst.body.toString().match(/<Key>/g) || []).length;
  const acked = res.filter((r) => r.status === 200).length;
  log(`after restart: acknowledged uploads=${acked}, intact (sha256 equal to the source)=${good} (of which ${lostAck} finished server-side but the client never got the answer), absent(404)=${absent}, WRONG OR PARTIAL=${wrong}, listed=${listed}; tmp files before restart=${tmpBefore}, after=${spawnSync('sh', ['-c', `find ${T.LOAD_MOUNT} -name '*.tmp' | wc -l`]).stdout.toString().trim()}; /health/ready=${(await raw(ADP, 'GET', '/health/ready', {})).status}`);
};

const target = PHASES[phase];
if (!target) { console.error('phases:', Object.keys(PHASES).join(' ')); process.exit(2); }
target().then(() => { log('DONE'); process.exit(0); }).catch((e) => { log('FAILED', e.stack || e.message); process.exit(1); });
module.exports = { PHASES };
