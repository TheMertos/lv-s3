// Real-browser check of a SEALED (encrypt-at-rest) bucket: an MP4 behind a presigned URL must play and seek, and the
// seek must be served by HTTP Range (206) from the seekable format.
//   NODE_PATH=<playwright dir> node browser_sealed_seek.cjs <chromium|firefox> <presigned-mp4-url> <outdir>
// The URL is passed on the command line only to this local process; it is never written to the output files.
const { chromium, firefox } = require('playwright');
const fs = require('fs');
const path = require('path');

const [, , which, url, outdir] = process.argv;
const type = which === 'firefox' ? firefox : chromium;
fs.mkdirSync(outdir, { recursive: true });
const log = (m) => console.log(m);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  [' + detail + ']' : ''}`); };

function descendants() {
  const kids = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(Number(d));
    } catch { /* gone */ }
  }
  const out = [];
  const walk = (p) => { for (const c of kids.get(p) ?? []) { out.push(c); walk(c); } };
  walk(process.pid);
  return out;
}

(async () => {
  const browser = await type.launch({ headless: true, args: which === 'chromium' ? ['--no-sandbox'] : [] });
  const own = descendants();
  log(`${which} ${browser.version()} launched, own pids ${own.join(',')}`);
  try {
    const ctx = await browser.newContext({ viewport: { width: 640, height: 420 } });
    const page = await ctx.newPage();
    const seen = [];
    page.on('response', (r) => {
      if (r.url().split('?')[0].endsWith('/sealed-clip.mp4')) {
        seen.push({ status: r.status(), range: r.request().headers()['range'] ?? '-', cr: r.headers()['content-range'] ?? '-' });
      }
    });
    // a page on the browser's own origin that embeds the presigned URL (cross-origin media, as a real app would)
    await page.setContent('<video id="v" controls muted preload="auto" width="480"></video>');
    const res = await page.evaluate(async (u) => {
      const v = document.getElementById('v');
      v.src = u;
      await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = () => no(new Error('video error ' + (v.error && v.error.code))); setTimeout(() => no(new Error('timeout loading')), 90000); });
      const dur = v.duration;
      v.currentTime = dur * 0.8;
      await new Promise((ok, no) => { v.onseeked = ok; setTimeout(() => no(new Error('timeout seeking')), 90000); });
      return { dur, at: v.currentTime, w: v.videoWidth, h: v.videoHeight };
    }, url).catch((e) => ({ error: String(e) }));
    check('sealed object loads and decodes a frame through a presigned URL', !res.error && res.w > 0, res.error || `${res.w}x${res.h}, ${res.dur?.toFixed(1)}s`);
    check('seek to ~80% completes', !res.error && Math.abs(res.at - res.dur * 0.8) < 1, res.error || `${res.at?.toFixed(2)}s`);
    const partial = seen.filter((s) => s.status === 206);
    check('the browser was answered with HTTP 206 (Range)', partial.length > 0, `${seen.length} requests, ${partial.length} partial: ${partial.slice(0, 4).map((s) => s.range + ' -> ' + s.cr).join(' | ')}`);
    // A seek in a large file must make the browser ask for the MIDDLE of the file, not only `bytes=0-`.
    const startOf = (r) => { const m = /bytes=(\d+)-/.exec(r); return m ? Number(m[1]) : -1; };
    const mid = partial.filter((s) => startOf(s.range) > 0);
    check('a request started in the middle of the file (a real seek, not one read of everything)', mid.length > 0, mid.slice(0, 3).map((s) => s.range + ' -> ' + s.cr).join(' | ') || 'none');
    await page.screenshot({ path: path.join(outdir, `${which}-sealed-seek.png`) });
    await ctx.close();
  } finally {
    await browser.close();
  }
  const alive = own.filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } });
  log(`browser closed; own pids still alive: ${alive.length ? alive.join(',') : 'none'}`);
  for (const p of alive) { try { process.kill(p, 'SIGKILL'); log(`killed leftover own pid ${p}`); } catch { /* gone */ } }
  log(failed ? `RESULT ${failed} FAILED` : 'RESULT ALL PASS');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
