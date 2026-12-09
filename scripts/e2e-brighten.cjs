#!/usr/bin/env node
/**
 * Acceptance run for "Làm sáng bản quét" (0.9.9), in real Chromium, on
 * tests/fixtures/scan-clean.pdf (made by scripts/make_scan_clean_fixture.py:
 * page 1 a grey copy with a faint stamp, an invisible OCR text layer and a
 * sticky note; 2 text; 3 a phone photo, page turned; 4 a black-and-white
 * scan; 5 text with a small photo):
 *  - the button sits after "In" in the desktop top bar once the document is
 *    known to hold scans, and the bar still fits a 1280 px window
 *  - the dialog finds the two scanned pages, shows page 1 before and after
 *    (after: white paper; before: grey), redraws it for another filter,
 *    counts only scanned pages among those chosen
 *  - "Làm sáng" changes the document in one undo step and offers "In"; the
 *    exported file is checked with MuPDF and pikepdf: page 1's picture is
 *    a new JPEG at the same place, its paper white, the OCR text layer and
 *    the sticky note kept, the text page untouched; undo brings the grey
 *    picture back byte for byte
 *  - a document of real text has no button in the desktop bar; on a phone
 *    the item is always in ⋮ (for such a document the dialog says there is
 *    nothing to do) and the dialog fits the screen
 *  - nothing leaves the device; no page errors
 *
 * Usage: node scripts/e2e-brighten.cjs
 *        BASE=http://localhost:4173 node scripts/e2e-brighten.cjs
 */
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'out', 'e2e-brighten');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const FIX = (f) => path.join(ROOT, 'tests/fixtures', f);
const PROD = !!process.env.BASE;

const results = [];
let stepName = 'start';
function check(name, ok, detail = '') {
  stepName = name;
  results.push({ name, ok: !!ok, detail: String(detail ?? '') });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tid = (id) => `[data-testid="${id}"]`;
const benignRenderRace = (m) => m.type() === 'error' && /ERR_FILE_NOT_FOUND/.test(m.text()) && /^blob:/.test(m.location()?.url ?? '');

/** What MuPDF and pikepdf read in an exported file (see the header). */
function inspect(file) {
  const code = `
import hashlib, json, sys
import numpy as np, pikepdf, pymupdf
d = pymupdf.open(sys.argv[1]); s = pikepdf.open(sys.argv[1])
out = []
for i, p in enumerate(d):
    imgs = p.get_images()
    info = {'text': p.get_text(), 'annots': len(list(p.annots())), 'rot': p.rotation, 'images': []}
    xo = s.pages[i].obj.get('/Resources', {}).get('/XObject', {})
    for x in imgs:
        st = pikepdf.Stream if False else None
        pix = pymupdf.Pixmap(d, x[0])
        if pix.n != 3: pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
        a = np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width, pix.n)[..., :3]
        corner = a[60:260, 60:260].min(-1)
        raw = d.xref_stream_raw(x[0])
        info['images'].append({'w': x[2], 'h': x[3], 'filter': x[8], 'md5': hashlib.md5(raw).hexdigest(), 'paper': float(np.median(corner)),
                               'bbox': [round(v, 1) for v in p.get_image_bbox(x[7])]})
    c = s.pages[i].obj.get('/Contents')
    body = b''.join(x.read_bytes() for x in c) if isinstance(c, pikepdf.Array) else (c.read_bytes() if c is not None else b'')
    info['invisible'] = b'3 Tr' in body
    info['contents'] = hashlib.md5(body).hexdigest()
    out.append(info)
print(json.dumps(out))
`;
  return JSON.parse(execFileSync('python3', ['-c', code, file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
}

async function startServer() {
  if (PROD) return { base: process.env.BASE, stop() {} };
  const port = 5196;
  const proc = spawn('npx', ['vite', '--port', String(port), '--strictPort'], { cwd: ROOT, stdio: 'ignore', detached: true });
  const kill = () => {
    try {
      process.kill(-proc.pid, 'SIGTERM');
    } catch {}
  };
  process.on('exit', kill);
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(base)).ok) {
        const b = await chromium.launch();
        const p = await b.newPage();
        await p.goto(base + '/?e2e');
        await p.waitForSelector(tid('state-empty'), { timeout: 60000 }).catch(() => {});
        await p.waitForTimeout(2000);
        await b.close();
        return { base, stop: kill };
      }
    } catch {}
    await sleep(200);
  }
  kill();
  throw new Error('vite did not start');
}

let onCrash = async () => {};

(async () => {
  const server = await startServer();
  const origin = new URL(server.base).origin;
  const browser = await chromium.launch({ env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
  const errors = [];
  const requests = [];
  const track = (p) => {
    p.on('request', (r) => requests.push(r.url()));
    p.on('pageerror', (e) => errors.push(`${e.message} @${stepName}`));
    p.on('console', (m) => m.type() === 'error' && !benignRenderRace(m) && errors.push(`${m.text()} ${m.location()?.url ?? ''} @${stepName}`));
  };

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, acceptDownloads: true });
  const page = await ctx.newPage();
  track(page);
  onCrash = () => page.screenshot({ path: path.join(OUT, 'crash.png') });
  const waitPages = (p, n) => p.waitForFunction((n) => window.__ezpdf?.pages().length === n && document.querySelector('[data-testid="page-total"]')?.textContent?.includes(`/ ${n}`), n, { timeout: 60000 });
  /** median brightness of the preview's top-left paper (the picture as shown) */
  const previewPaper = (p) =>
    p.evaluate(async () => {
      const img = document.querySelector('[data-testid="brighten-preview"]');
      if (!img) return null;
      await img.decode().catch(() => {});
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const w = Math.round(c.width * 0.15), h = Math.round(c.height * 0.1);
      const d = g.getImageData(Math.round(c.width * 0.04), Math.round(c.height * 0.03), w, h).data;
      const v = [];
      for (let i = 0; i < d.length; i += 4) v.push(Math.min(d[i], d[i + 1], d[i + 2]));
      v.sort((a, b) => a - b);
      return { median: v[v.length >> 1], w: img.naturalWidth, h: img.naturalHeight, levels: new Set(v).size };
    });
  const waitPreview = (p, filter, show) =>
    p.waitForFunction(
      ({ filter, show }) => {
        const i = document.querySelector('[data-testid="brighten-preview"]');
        return i && i.dataset.filter === filter && i.dataset.ready === '1' && i.dataset.show === show && i.complete && i.naturalWidth > 0;
      },
      { filter, show },
      { timeout: 60000 },
    );
  const exportFile = async (p, name) => {
    const dl = p.waitForEvent('download');
    await p.click(tid('btn-export'));
    const d = await dl;
    const f = path.join(OUT, name);
    await d.saveAs(f);
    return f;
  };

  await page.goto(server.base + '/?e2e');
  await page.waitForSelector(tid('state-empty'), { timeout: 60000 });
  await page.setInputFiles(tid('file-input'), FIX('scan-clean.pdf'));
  await waitPages(page, 5);
  await sleep(800);
  const original = inspect(FIX('scan-clean.pdf'));

  // 1. the button: in the desktop bar once the document is known to hold scans
  await page.waitForSelector(`${tid('top-bar')} ${tid('btn-brighten')}`, { timeout: 30000 });
  {
    const where = await page.evaluate(() => {
      const b = document.querySelector('[data-testid="top-bar"] [data-testid="btn-brighten"]');
      const bar = document.querySelector('[data-testid="top-bar"]');
      const exp = document.querySelector('[data-testid="btn-export"]').getBoundingClientRect();
      return b && { prev: b.previousElementSibling?.dataset.testid, label: b.getAttribute('aria-label'), fits: bar.scrollWidth <= bar.clientWidth + 1 && exp.right <= innerWidth };
    });
    check('“Làm sáng bản quét” sits right after In in the top bar; the bar fits 1280 px', where && where.prev === 'btn-print' && /Làm sáng bản quét/.test(where.label) && where.fits, JSON.stringify(where));
  }

  // 2. the dialog: which pages, the preview
  await page.click(tid('btn-brighten'));
  await page.waitForSelector(tid('brighten-found'), { timeout: 60000 });
  const found = await page.evaluate(() => {
    const f = document.querySelector('[data-testid="brighten-found"]');
    return { scans: +f.dataset.scans, pages: +f.dataset.pages, text: f.textContent, filter: document.querySelector('[role="radio"][aria-checked="true"]')?.dataset.testid };
  });
  check('the dialog finds the 2 scanned pages of 5 (pages 1 and 3), “Màu sạch” chosen', found.scans === 2 && found.pages === 5 && /trang 1, 3/.test(found.text) && found.filter === 'brighten-filter-clean', JSON.stringify(found));
  await waitPreview(page, 'clean', 'after');
  const after = await previewPaper(page);
  await page.click(tid('brighten-show-before'));
  await waitPreview(page, 'clean', 'before');
  const before = await previewPaper(page);
  const shownPage = await page.getAttribute(tid('brighten-preview-page'), 'data-page');
  check('preview of page 1: grey before, white paper after', shownPage === '1' && before.median < 200 && after.median >= 250, `before ${before.median}, after ${after.median} (${after.w}×${after.h})`);
  await page.screenshot({ path: path.join(OUT, 'dialog-before.png') });
  await page.click(tid('brighten-filter-bw'));
  await waitPreview(page, 'bw', 'after');
  const bw = await previewPaper(page);
  check('another filter redraws the preview (“Đen trắng”: black and white only)', bw && bw.median === 255 && bw.levels <= 12, JSON.stringify(bw));
  const remembered = await page.evaluate(() => localStorage.getItem('ezpdf.brighten.filter'));
  await page.click(tid('brighten-filter-clean'));
  await waitPreview(page, 'clean', 'after');
  await page.screenshot({ path: path.join(OUT, 'dialog-after.png') });

  // pages: only scans count
  await page.click(tid('brighten-pages-list'));
  await page.fill(tid('brighten-pages-text'), '2-4');
  const plan24 = await page.evaluate(() => {
    const p = document.querySelector('[data-testid="brighten-plan"]');
    return { n: +p.dataset.count, text: p.textContent, go: document.querySelector('[data-testid="brighten-go"]').textContent };
  });
  await page.fill(tid('brighten-pages-text'), '2');
  const plan2 = await page.evaluate(() => ({ n: +document.querySelector('[data-testid="brighten-plan"]').dataset.count, off: document.querySelector('[data-testid="brighten-go"]').disabled }));
  check(
    'pages chosen: only scanned ones count (2-4 → page 3; page 2 alone → nothing to do)',
    plan24.n === 1 && /Trang 2, 4 không phải trang quét/.test(plan24.text) && /Làm sáng 1 trang/.test(plan24.go) && plan2.n === 0 && plan2.off && remembered === 'bw',
    `${plan24.text} · ${plan24.go} · page 2: ${JSON.stringify(plan2)} · remembered ${remembered}`,
  );
  await page.click(tid('brighten-pages-all'));

  // 3. go
  await page.click(tid('brighten-go'));
  await page.waitForSelector(tid('brighten-dialog'), { state: 'detached', timeout: 120000 });
  await page.waitForSelector(tid('btn-output-action'), { timeout: 60000 });
  await waitPages(page, 5);
  const banner = await page.textContent(tid('banner-output-text'));
  const action = await page.textContent(tid('btn-output-action'));
  check('done: the dialog closes, a notice says so and offers “In”', /Đã làm sáng 2 trang quét \(Màu sạch\)/.test(banner) && action.trim() === 'In', `${banner} [${action}]`);
  await sleep(800);
  await page.screenshot({ path: path.join(OUT, 'viewer-after.png') });
  const doneFile = await exportFile(page, 'brightened.pdf');
  const done = inspect(doneFile);
  const p1 = done[0].images[0], o1 = original[0].images[0];
  check(
    'exported: page 1 holds a new JPEG of the same size at the same place, paper white',
    done[0].images.length === 1 && p1.filter === 'DCTDecode' && p1.md5 !== o1.md5 && p1.w === o1.w && p1.h === o1.h && JSON.stringify(p1.bbox) === JSON.stringify(o1.bbox) && p1.paper >= 250 && o1.paper < 200,
    `paper ${o1.paper} → ${p1.paper}, bbox ${JSON.stringify(p1.bbox)}`,
  );
  check(
    'exported: OCR text layer kept and invisible, sticky note kept, the turned photo page cleaned and still turned',
    done[0].text === original[0].text && done[0].invisible && done[0].annots === original[0].annots && done[2].rot === 90 && done[2].images[0].md5 !== original[2].images[0].md5,
    `${JSON.stringify(done[0].text.slice(0, 40))} · notes ${done[0].annots} · page 3 /Rotate ${done[2].rot}`,
  );
  check(
    'exported: text page, black-and-white scan and small photo untouched',
    done[1].text === original[1].text && done[3].images[0].md5 === original[3].images[0].md5 && done[4].images[0].md5 === original[4].images[0].md5,
    '',
  );

  // 4. undo
  await page.click(tid('btn-undo'));
  await sleep(500);
  await waitPages(page, 5);
  await page.waitForFunction(() => !document.querySelector('[data-testid="state-loading"]'), null, { timeout: 30000 }).catch(() => {});
  await sleep(800);
  const undone = inspect(await exportFile(page, 'undone.pdf'));
  check('undo brings the grey pictures back, byte for byte', undone[0].images[0].md5 === o1.md5 && undone[2].images[0].md5 === original[2].images[0].md5, `${undone[0].images[0].md5.slice(0, 8)} / ${o1.md5.slice(0, 8)}`);

  // 5. a document without scans: no button in the desktop bar
  await page.setInputFiles(tid('file-input'), FIX('sample.pdf'));
  await page.waitForFunction(() => window.__ezpdf?.pages().length === 4, null, { timeout: 60000 });
  await sleep(3500);
  const noButton = !(await page.$(`${tid('top-bar')} ${tid('btn-brighten')}`));
  check('a document of real text: no “Làm sáng bản quét” in the desktop bar', noButton);

  // 6. phone
  {
    const pctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true, acceptDownloads: true });
    const pp = await pctx.newPage();
    track(pp);
    await pp.goto(server.base + '/?e2e');
    await pp.waitForSelector(tid('state-empty'), { timeout: 60000 });
    // a document without scans: ⋮ still has the item, the dialog says there is nothing to do
    await pp.setInputFiles(tid('file-input'), FIX('sample.pdf'));
    await pp.waitForFunction(() => window.__ezpdf?.pages().length === 4, null, { timeout: 60000 });
    await sleep(800);
    await pp.click(tid('btn-more'));
    await pp.click(tid('btn-brighten'));
    await pp.waitForSelector(tid('brighten-none'), { timeout: 60000 });
    const none = await pp.textContent(tid('brighten-none'));
    check('phone, a document without scans: the dialog says there is nothing to brighten', /không có trang quét/.test(none), none.slice(0, 80));
    await pp.click(tid('brighten-ok'));
    await pp.setInputFiles(tid('file-input'), FIX('scan-clean.pdf'));
    await pp.waitForFunction(() => window.__ezpdf?.pages().length === 5, null, { timeout: 60000 });
    if (await pp.$(tid('btn-draft-original'))) await pp.click(tid('btn-draft-original'));
    await sleep(800);
    await pp.click(tid('btn-more'));
    await pp.click(tid('btn-brighten'));
    await pp.waitForSelector(tid('brighten-found'), { timeout: 60000 });
    await waitPreview(pp, 'clean', 'after');
    const fit = await pp.evaluate(() => {
      const d = document.querySelector('[data-testid="brighten-dialog"]').getBoundingClientRect();
      const i = document.querySelector('[data-testid="brighten-preview"]').getBoundingClientRect();
      const go = document.querySelector('[data-testid="brighten-go"]');
      return { d: [Math.round(d.left), Math.round(d.right)], img: Math.round(i.width), wide: innerWidth, go: !!go };
    });
    check('phone: “Làm sáng bản quét” in ⋮, the dialog and its preview fit the screen', fit.d[0] >= 0 && fit.d[1] <= fit.wide && fit.img > 100 && fit.img <= fit.wide && fit.go, JSON.stringify(fit));
    await pp.screenshot({ path: path.join(OUT, 'phone-dialog.png') });
    // the turned photo page, by number (the phone counts the page under the middle of the screen as in view)
    await pp.click(tid('brighten-pages-list'));
    await pp.fill(tid('brighten-pages-text'), '3');
    await pp.click(tid('brighten-go'));
    await pp.waitForSelector(tid('btn-output-action'), { timeout: 120000 });
    const pb = await pp.textContent(tid('banner-output-text'));
    check('phone: page 3 (stored turned) brightened, the notice offers “In”', /Đã làm sáng 1 trang quét/.test(pb), pb);
    await pctx.close();
  }

  const outside = requests.filter((u) => !u.startsWith(origin) && !u.startsWith('blob:') && !u.startsWith('data:'));
  check('nothing leaves the device (no requests outside the app)', outside.length === 0, outside.slice(0, 3).join(' '));
  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();
  server.stop();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 1));
  process.exit(failed.length ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  await onCrash().catch(() => {});
  check(`crashed at: ${stepName}`, false, e.message);
  process.exit(1);
});
