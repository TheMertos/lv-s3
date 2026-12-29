// Real-browser behaviour of lv-s3 objects: image, MP4 seeking (Range), HTML must DOWNLOAD (not render), SVG likewise.
//   NODE_PATH=<playwright dir> node browser_media.cjs <chromium|firefox> <base-url> <public-bucket> <outdir>
// Objects must already exist under <bucket>/browser/: pic.png, clip.mp4, page.html, vector.svg.
const { chromium, firefox } = require('playwright');
const fs = require('fs');
const path = require('path');

const [, , which, base, bucket, outdir] = process.argv;
const type = which === 'firefox' ? firefox : chromium;
fs.mkdirSync(outdir, { recursive: true });
const log = (m) => console.log(m);
const U = (k) => `${base}/${bucket}/browser/${k}`;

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

let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  [' + detail + ']' : ''}`); };

(async () => {
  const browser = await type.launch({ headless: true, args: which === 'chromium' ? ['--no-sandbox'] : [] });
  const own = descendants();
  log(`${which} ${browser.version()} launched, own pids ${own.join(',')}`);
  try {
    const ctx = await browser.newContext({ viewport: { width: 900, height: 700 }, acceptDownloads: true });
    const page = await ctx.newPage();

    // 1) image renders in an <img> (cross-origin, public bucket: needs CORP/CORS and a correct type)
    await page.setContent(`<body style="margin:0;background:#ddd"><img id="i" src="${U('pic.png')}" style="width:300px"></body>`);
    await page.waitForFunction(() => document.getElementById('i').complete, null, { timeout: 30000 });
    const img = await page.evaluate(() => ({ w: document.getElementById('i').naturalWidth, h: document.getElementById('i').naturalHeight }));
    check('image renders (naturalWidth > 0)', img.w > 0, `${img.w}x${img.h}`);
    await page.screenshot({ path: path.join(outdir, `${which}-image.png`) });

    // 2) video plays and SEEKS: the browser must be able to Range-request the middle of the file.
    // MP4 (H.264/AAC) where the browser has the codecs (Chromium); WebM otherwise (Playwright's Firefox has no H.264).
    const h264 = await page.evaluate(() => document.createElement('video').canPlayType('video/mp4; codecs="avc1.42E01E, mp4a.40.2"') !== '');
    const clip = h264 ? 'clip.mp4' : 'clip.webm';
    log(`video object: ${clip} (H.264 supported by this browser: ${h264})`);
    const ranges = [];
    page.on('response', (r) => { if (r.url().includes(clip)) ranges.push(`${r.status()}:${r.request().headers()['range'] ?? '-'}`); });
    await page.setContent(`<body style="margin:0"><video id="v" src="${U(clip)}" muted preload="auto" style="width:480px"></video></body>`);
    const canPlay = await page.evaluate(() => new Promise((res) => {
      const v = document.getElementById('v');
      if (v.readyState >= 2) return res(true);
      v.addEventListener('loadeddata', () => res(true), { once: true });
      v.addEventListener('error', () => res(false), { once: true });
      setTimeout(() => res(false), 20000);
    }));
    check(`${clip} loads and decodes a frame`, canPlay);
    if (canPlay) {
      const seek = await page.evaluate(() => new Promise((res) => {
        const v = document.getElementById('v');
        const target = Math.max(0.5, (v.duration || 2) * 0.8);
        v.addEventListener('seeked', () => res({ ok: true, at: v.currentTime, dur: v.duration }), { once: true });
        v.currentTime = target;
        setTimeout(() => res({ ok: false }), 20000);
      }));
      check(`${clip} seek to ~80% completes`, seek.ok, seek.ok ? `at ${seek.at.toFixed(2)}s of ${seek.dur.toFixed(2)}s` : 'timeout');
      const partial = ranges.filter((r) => r.startsWith('206:'));
      check('seeking used HTTP Range (206 responses)', partial.length > 0, `${ranges.length} requests, ${partial.length} partial`);
      await page.screenshot({ path: path.join(outdir, `${which}-video-seeked.png`) });
    }

    // 3) HTML must DOWNLOAD, never render inline (stored XSS rule), and be sandboxed
    const head = await page.request.get(U('page.html'));
    check('HTML is served as attachment', /attachment/i.test(head.headers()['content-disposition'] ?? ''), head.headers()['content-disposition']);
    check('HTML carries CSP sandbox', /sandbox/i.test(head.headers()['content-security-policy'] ?? ''), head.headers()['content-security-policy']);
    check('HTML has nosniff', (head.headers()['x-content-type-options'] ?? '') === 'nosniff');
    const p2 = await ctx.newPage();
    let downloaded = null;
    p2.on('download', (d) => { downloaded = d; });
    await p2.goto(U('page.html')).catch(() => undefined);
    await p2.waitForTimeout(1500);
    const rendered = await p2.evaluate(() => document.body && document.body.innerText).catch(() => '');
    check('HTML triggers a download in the browser', downloaded !== null, downloaded ? downloaded.suggestedFilename() : 'no download event');
    check('HTML script did NOT run in the page', !String(rendered).includes('XSS-EXECUTED'), JSON.stringify(String(rendered).slice(0, 40)));
    await p2.screenshot({ path: path.join(outdir, `${which}-html-not-rendered.png`) });

    // 4) SVG: opened as a document it must also be an attachment; as <img> it is harmless and renders
    const svg = await page.request.get(U('vector.svg'));
    check('SVG document is served as attachment + sandbox', /attachment/i.test(svg.headers()['content-disposition'] ?? '') && /sandbox/i.test(svg.headers()['content-security-policy'] ?? ''));
    await page.setContent(`<body style="margin:0"><img id="s" src="${U('vector.svg')}" width="120"></body>`);
    await page.waitForFunction(() => document.getElementById('s').complete, null, { timeout: 15000 });
    check('SVG still renders inside <img>', await page.evaluate(() => document.getElementById('s').naturalWidth > 0));
  } catch (e) {
    failed++; log(`ERROR ${String(e.message).split('\n')[0]}`);
  } finally {
    await browser.close();
    await new Promise((r) => setTimeout(r, 1000));
    const left = own.filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } });
    log(`browser closed; own pids still alive: ${left.length ? left.join(',') : 'none'}`);
    for (const p of left) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
  }
  log(failed ? `RESULT ${failed} FAILED` : 'RESULT ALL PASS');
  process.exit(failed ? 1 : 0);
})();
