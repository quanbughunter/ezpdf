/**
 * "Làm sáng bản quét" on a scanned PDF, as the export worker runs it
 * (src/engine/scan-clean.ts), with every filter. The files are checked by
 * scripts/verify_scan_clean.py (qpdf, MuPDF, pikepdf), which reads them
 * itself rather than trusting what is reported here.
 *
 *   tsx tests/scan-clean-probe.ts [fixture.pdf] [out dir]
 *
 * The worker makes its JPEGs with OffscreenCanvas; here Pillow does (quality
 * 85, the same as the worker's 0.85). A run on any other PDF works too and
 * writes the same files.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { init, type WrappedPdfiumModule } from '@embedpdf/pdfium';
import { CLEAN_FILTERS, cleanPage, fitPixels, MAX_PIXELS, scanPages, type CleanReport } from '../src/engine/scan-clean';
import { Wasm } from '../src/engine/wasm';
import type { Img } from '../src/scan/process';

const fixture = process.argv[2] ?? 'tests/fixtures/scan-clean.pdf';
const out = process.argv[3] ?? 'out/scan-clean';
mkdirSync(out, { recursive: true });
const toAB = (b: Buffer) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const m: WrappedPdfiumModule = await init({ wasmBinary: toAB(readFileSync('node_modules/@embedpdf/pdfium/dist/pdfium.wasm')) });
m.PDFiumExt_Init();
const w = new Wasm(m);

let failures = 0, checks = 0;
const check = (ok: boolean, what: string) => {
  checks++;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
};

const encode = async (img: Img) => {
  const raw = join(out, '_enc.rgba'), jpg = join(out, '_enc.jpg');
  writeFileSync(raw, img.data);
  execFileSync('python3', ['-c', 'import sys\nfrom PIL import Image\nImage.frombytes("RGBA",(int(sys.argv[2]),int(sys.argv[3])),open(sys.argv[1],"rb").read()).convert("RGB").save(sys.argv[4],quality=85)', raw, String(img.width), String(img.height), jpg]);
  return new Uint8Array(readFileSync(jpg));
};

function save(doc: number) {
  const writer = m.PDFiumExt_OpenFileWriter();
  try {
    if (!m.PDFiumExt_SaveAsCopy(doc, writer)) throw new Error('save failed');
    const size = m.PDFiumExt_GetFileWriterSize(writer);
    const ptr = w.malloc(size);
    try {
      m.PDFiumExt_GetFileWriterData(writer, ptr, size);
      return new Uint8Array(w.heap.subarray(ptr, ptr + size));
    } finally {
      w.free(ptr);
    }
  } finally {
    m.PDFiumExt_CloseFileWriter(writer);
  }
}

const bytes = new Uint8Array(readFileSync(fixture));
const src = w.copyIn(bytes);
const open = () => {
  const d = m.FPDF_LoadMemDocument(src, bytes.byteLength, '');
  if (!d) throw new Error(`PDFium could not open ${fixture}`);
  return d;
};

const probe = open();
const pages = scanPages(m, probe);
m.FPDF_CloseDocument(probe);
console.log(pages.map((p) => `${p.index + 1}:${p.pictures ? `scan ${p.width}×${p.height} ${p.dpi} dpi` : p.why}`).join('  '));
const isFixture = fixture.endsWith('tests/fixtures/scan-clean.pdf');
if (isFixture) {
  check(
    pages.map((p) => (p.pictures ? 'scan' : p.why)).join(' ') === 'scan no-picture scan bilevel small',
    'pages told apart: grey scan, text, turned photo, black-and-white scan, small picture',
  );
  check(pages[0].dpi === 150 && pages[0].width === 1240 && pages[2].w > pages[2].h, 'resolution read; the turned page is landscape as shown');
}

const results: Record<string, { file: string; reports: (CleanReport | null)[]; ms: number }> = {};
for (const filter of CLEAN_FILTERS) {
  const doc = open();
  const t0 = performance.now();
  const reports: (CleanReport | null)[] = [];
  for (const p of pages) reports.push(await cleanPage(m, doc, p.index, filter, encode));
  const file = join(out, `${filter}.pdf`);
  writeFileSync(file, save(doc));
  m.FPDF_CloseDocument(doc);
  const ms = Math.round(performance.now() - t0);
  results[filter] = { file, reports, ms };
  const done = reports.filter(Boolean).length;
  check(done === pages.filter((p) => p.pictures).length && reports.every((r, i) => !r === !pages[i].pictures), `${filter}: every scanned page cleaned, the others untouched (${done} pages, ${ms} ms)`);
}

// a picture bigger than the limit is scaled down, colours averaged
{
  const W = 4000, H = 3000, data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const x = i % W;
    data[i * 4] = x < W / 2 ? 200 : 40;
    data[i * 4 + 1] = 100;
    data[i * 4 + 2] = 50;
    data[i * 4 + 3] = 255;
  }
  const small = fitPixels({ width: W, height: H, data }, 1e6);
  const left = small.data[(10 * small.width + 10) * 4], right = small.data[(10 * small.width + small.width - 10) * 4];
  check(small.width * small.height <= 1e6 && Math.abs(small.width / small.height - 4 / 3) < 0.01 && left === 200 && right === 40, `fitPixels: ${W}×${H} → ${small.width}×${small.height}, sides kept`);
  check(MAX_PIXELS === 16e6, 'pictures are scaled down from 16 million pixels (iPhone canvas limit)');
}

writeFileSync(join(out, 'expected.json'), JSON.stringify({ fixture, pages, results, checks, failures }, null, 1));
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
