// Renders page 1 of a (remote) PDF in a real headless browser with pdf.js and reports measurable facts.
//   NODE_PATH=<playwright dir> node browser_pdf_render.cjs <chromium|firefox> <pdf-url> <outdir> <pdfjs-dist-dir>
// The PDF is fetched BY THE BROWSER from <pdf-url> (so the server's CORS, Range and headers are really exercised),
// then drawn to a canvas. We measure the canvas (size, share of non-white pixels) and screenshot the page.
// Only this script's own browser processes are tracked and closed.
const { chromium, firefox } = require('playwright');
const fs = require('fs');
const http = require('http');
const path = require('path');

const [, , which, pdfUrl, outdir, pdfjsDir] = process.argv;
const type = which === 'firefox' ? firefox : chromium;
fs.mkdirSync(outdir, { recursive: true });
const log = (m) => console.log(m);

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

const PAGE = `<!doctype html><meta charset="utf-8"><title>pdf render</title>
<body style="margin:0;background:#888"><canvas id="c"></canvas><pre id="out" style="position:fixed;left:8px;top:8px;background:#fff;padding:4px;font:12px monospace"></pre>
<script type="module">
import * as pdfjs from '/pdf.mjs';
pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.mjs';
const out = document.getElementById('out');
try {
  const t0 = performance.now();
  const task = pdfjs.getDocument({ url: ${JSON.stringify(pdfUrl)} });
  const pdf = await task.promise;
  const page = await pdf.getPage(1);
  const vp = page.getViewport({ scale: 1.0 });
  const scale = Math.min(1, 900 / vp.width);
  const v = page.getViewport({ scale });
  const c = document.getElementById('c');
  c.width = Math.floor(v.width); c.height = Math.floor(v.height);
  await page.render({ canvasContext: c.getContext('2d'), viewport: v }).promise;
  const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let nonWhite = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i] < 245 || px[i+1] < 245 || px[i+2] < 245) nonWhite++;
  const pct = (100 * nonWhite / (px.length / 4)).toFixed(1);
  window.__result = { ok: true, pages: pdf.numPages, width: c.width, height: c.height, nonWhitePct: Number(pct), ms: Math.round(performance.now() - t0) };
  out.textContent = 'rendered: ' + pdf.numPages + ' pages, page 1 ' + c.width + 'x' + c.height + ', non-white ' + pct + '%';
} catch (e) { window.__result = { ok: false, error: String(e && e.message || e) }; out.textContent = 'FAILED: ' + window.__result.error; }
</script>`;

(async () => {
  const dir = fs.mkdtempSync('/root/.hermes/cache/scratch/pdfjs-');
  fs.copyFileSync(path.join(pdfjsDir, 'build/pdf.mjs'), path.join(dir, 'pdf.mjs'));
  fs.copyFileSync(path.join(pdfjsDir, 'build/pdf.worker.mjs'), path.join(dir, 'pdf.worker.mjs'));
  fs.writeFileSync(path.join(dir, 'index.html'), PAGE);
  const srv = http.createServer((req, res) => {
    const f = path.join(dir, req.url === '/' ? 'index.html' : path.basename(req.url.split('?')[0]));
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html' : 'text/javascript' });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/`;

  const browser = await type.launch({ headless: true, args: which === 'chromium' ? ['--no-sandbox'] : [] });
  const own = descendants();
  log(`${which} ${browser.version()} launched, own pids ${own.join(',')}`);
  let failed = 0;
  try {
    const page = await (await browser.newContext({ viewport: { width: 1000, height: 1300 } })).newPage();
    const reqs = [];
    page.on('response', (r) => { if (r.url().includes('.pdf') || r.url().startsWith(pdfUrl.split('?')[0])) reqs.push(`${r.status()} ${r.request().method()} range=${r.request().headers()['range'] ?? '-'} ct=${r.headers()['content-type']}`); });
    page.on('console', (m) => { if (m.type() === 'error') log(`console error: ${m.text().slice(0, 160)}`); });
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__result !== undefined, null, { timeout: 280000 });
    const r = await page.evaluate(() => window.__result);
    log(`pdf.js result: ${JSON.stringify(r)}`);
    log(`PDF requests the browser made (${reqs.length}): ${reqs.slice(0, 6).join(' | ')}`);
    const shot = path.join(outdir, `${which}-pdf-rendered.png`);
    await page.screenshot({ path: shot });
    log(`screenshot ${shot}`);
    const ok = r.ok && r.pages >= 1 && r.nonWhitePct > 0.5;
    log(`${ok ? 'PASS' : 'FAIL'} PDF rendered in ${which} (${r.ok ? r.pages + ' pages, ' + r.nonWhitePct + '% non-white pixels' : r.error})`);
    if (!ok) failed++;
  } catch (e) {
    failed++; log(`ERROR ${String(e.message).split('\n')[0]}`);
  } finally {
    await browser.close();
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 1000));
    const left = own.filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } });
    log(`browser closed; own pids still alive: ${left.length ? left.join(',') : 'none'}`);
    for (const p of left) { try { process.kill(p, 'SIGKILL'); log(`killed leftover own pid ${p}`); } catch { /* gone */ } }
  }
  process.exit(failed ? 1 : 0);
})();
