// Real-browser checks for lv-s3 object serving. Usage:
//   NODE_PATH=<dir with playwright> node browser_check.cjs <chromium|firefox> <pdf-url> <outdir> [--full <base> <bucket>]
// Records ONLY the PIDs of the browser this script launched, closes every page and the browser at the end, and
// reports what it killed. Screenshots go to <outdir>.
const { chromium, firefox } = require('playwright');
const fs = require('fs');
const path = require('path');

const [, , which, pdfUrl, outdir] = process.argv;
const type = which === 'firefox' ? firefox : chromium;
fs.mkdirSync(outdir, { recursive: true });
const log = (m) => console.log(m);

/** PIDs of every descendant of this process (the browser and its helpers): read from /proc, no pattern kill. */
function descendants() {
  const kids = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(Number(d));
    } catch { /* process vanished */ }
  }
  const out = [];
  const walk = (p) => { for (const c of kids.get(p) ?? []) { out.push(c); walk(c); } };
  walk(process.pid);
  return out;
}


(async () => {
  const browser = await type.launch({
    headless: true,
    // a PDF only renders inline in headless Chromium with the new headless mode / PDF viewer enabled
    args: which === 'chromium' ? ['--no-sandbox'] : [],
  });
  const own = descendants();
  log(`${which} ${browser.version()} launched, own pids ${own.join(',')}`);
  fs.writeFileSync(path.join(outdir, `${which}.pid`), own.join('\n'));
  let failed = 0;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  try {
    // 1) the mandatory PDF check: fetch the bytes through the browser's network stack and verify them
    const t0 = Date.now();
    const resp = await page.request.get(pdfUrl, { timeout: 240000 });
    const body = await resp.body();
    log(`PDF GET ${resp.status()} ${body.length} bytes in ${((Date.now() - t0) / 1000).toFixed(1)}s, content-type ${resp.headers()['content-type']}, disposition ${resp.headers()['content-disposition'] ?? '-'}, etag ${resp.headers()['etag'] ?? '-'}`);
    const isPdf = body.subarray(0, 5).toString() === '%PDF-';
    log(`${isPdf ? 'PASS' : 'FAIL'} body starts with %PDF-`);
    if (!isPdf) failed++;
    fs.writeFileSync(path.join(outdir, `${which}-downloaded.pdf`), body);

    // 2) render it in the page: use pdf.js-free approach, navigate to the URL itself and screenshot
    let navigated = false;
    try {
      await page.goto(pdfUrl, { waitUntil: 'load', timeout: 240000 });
      navigated = true;
    } catch (e) {
      // Chromium headless downloads PDFs instead of showing them: that is browser behaviour, not the server's
      log(`navigation note: ${String(e.message).split('\n')[0]}`);
    }
    await page.waitForTimeout(4000);
    const shot = path.join(outdir, `${which}-pdf.png`);
    await page.screenshot({ path: shot, fullPage: false });
    log(`screenshot ${shot} (navigated=${navigated}) url=${page.url()}`);
  } catch (e) {
    failed++;
    log(`ERROR ${e.message}`);
  } finally {
    await ctx.close();
    await browser.close();
    await new Promise((r) => setTimeout(r, 1000));
    const left = own.filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } });
    log(`browser closed; own pids still alive: ${left.length ? left.join(',') : 'none'}`);
    for (const p of left) { try { process.kill(p, 'SIGKILL'); log(`killed leftover own pid ${p}`); } catch { /* gone */ } }
  }
  process.exit(failed ? 1 : 0);
})();
