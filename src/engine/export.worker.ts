/// <reference lib="webworker" />
/**
 * ezPDF's own PDFium worker: a second, private PDFium instance next to
 * EmbedPDF's.
 *  - export: post-processes the bytes EmbedPDF saved (FreeText appearances
 *    with an embedded VN font, page rotations)
 *  - text editing: holds one copy of the document open while the "edit
 *    text" tool is on, lists a page's lines and replaces one line at a time,
 *    or takes the highlight off a passage (text-edit.ts), returning the new
 *    bytes
 *  - printing (browser, desktop): renders the finished PDF page by page to
 *    JPEG at print resolution, for the print-only page the app builds; the
 *    same rendering makes the page organizer's thumbnails
 *  - pages: puts a document together from pages of the open one, other PDFs
 *    and blank pages (page-ops.ts): rearranging, extracting, splitting
 *  - "Làm sáng bản quét": the scanned pictures of the pages run through the
 *    scan filters and put back in place (scan-clean.ts), with a preview of
 *    one page before and after
 * Runs off the UI thread; the document never leaves the device.
 */
import { init, type WrappedPdfiumModule } from '@embedpdf/pdfium';
import { finalizeExport, type FinalizeReport } from './vn-freetext-export';
import { TextEditor, TextEditError, type EditReport, type MarkReport, type MoveReport, type PageMark, type TextLine } from './text-edit';
import { assembleInPlace, assembleNew, pageInfos, PageOpsError, type PageInfo, type PlanPage } from './page-ops';
import { Wasm } from './wasm';
import { jpegWithDpi, pngWithDpi } from './image-meta';
import { lumaOf, tiffPage, type TiffPage } from './tiff-write';
import { addTextLayer, pageScan, type OcrTextPage, type PageScan } from './ocr-pdf';
import { cleanPage, scanPages, ScanCleanError, type CleanFilter, type CleanReport, type ScanPageInfo } from './scan-clean';
import type { Img } from '../scan/process';

export interface ExportRequest {
  id: number;
  kind?: 'export';
  bytes: ArrayBuffer;
  wasmUrl: string;
  fontUrl: string;
  /** absolute page rotations (quarter turns) to write as /Rotate */
  pageRotations?: Record<number, number>;
}

export type EditRequest =
  | { id: number; kind: 'edit-open'; bytes: ArrayBuffer; wasmUrl: string; fontUrl: string; boldFontUrl: string }
  | { id: number; kind: 'edit-lines'; session: number; pageIndex: number }
  | { id: number; kind: 'edit-replace'; session: number; pageIndex: number; key: string; text: string }
  /** "Bỏ tô sáng": the highlight under the line `key` and its passage */
  | { id: number; kind: 'edit-unmark'; session: number; pageIndex: number; key: string }
  /** "Kéo chữ": the line `key` moved by (dx, dy) points */
  | { id: number; kind: 'edit-move'; session: number; pageIndex: number; key: string; dx: number; dy: number }
  /** "Bỏ tô sáng hàng loạt": every highlight of a page */
  | { id: number; kind: 'edit-marks'; session: number; pageIndex: number }
  /** take off the highlights of these colours on a page, without saving */
  | { id: number; kind: 'edit-unmark-page'; session: number; pageIndex: number; colors: [number, number, number][] }
  /** the whole document as it now is */
  | { id: number; kind: 'edit-save'; session: number }
  | { id: number; kind: 'edit-close'; session: number };

export type RenderRequest =
  | { id: number; kind: 'render-open'; bytes: ArrayBuffer; wasmUrl: string }
  /** unrotated: drawn without the page's /Rotate (the caller turns it as it likes) */
  | { id: number; kind: 'render-page'; session: number; pageIndex: number; dpi: number; unrotated?: boolean; encode?: PageEncoding }
  /** what a page holds for OCR: text already, the resolution of its scan */
  | { id: number; kind: 'render-scan'; session: number; pageIndex: number }
  | { id: number; kind: 'render-close'; session: number };

/** OCR's searchable PDF: the words laid as invisible text over their pages (ocr-pdf.ts) */
export interface OcrPdfRequest {
  id: number;
  kind: 'ocr-pdf';
  bytes: ArrayBuffer;
  pages: OcrTextPage[];
  wasmUrl: string;
  fontUrl: string;
}
export type OcrPdfResponse = { id: number; ok: true; bytes: ArrayBuffer; words: number } | { id: number; ok: false; error: string; userError?: boolean };

/** Put a document together from pages (page-ops.ts). */
export interface PagesRequest {
  id: number;
  kind: 'pages-build';
  bytes: ArrayBuffer;
  extras: ArrayBuffer[];
  plan: PlanPage[];
  mode: 'in-place' | 'new';
  wasmUrl: string;
  fontUrl: string;
}

/** "Làm sáng bản quét" (scan-clean.ts) */
export type CleanRequest =
  | { id: number; kind: 'clean-open'; bytes: ArrayBuffer; wasmUrl: string }
  /** one page before and after, drawn at `dpi` and turned to `rotation` (absolute quarter turns) */
  | { id: number; kind: 'clean-preview'; session: number; pageIndex: number; filter: CleanFilter; dpi: number; rotation?: number }
  /** cleans one page of the session's working copy */
  | { id: number; kind: 'clean-page'; session: number; pageIndex: number; filter: CleanFilter }
  | { id: number; kind: 'clean-save'; session: number }
  | { id: number; kind: 'clean-close'; session: number };

export type CleanResponse =
  | { id: number; ok: true; session: number; pages: ScanPageInfo[] }
  | { id: number; ok: true; before: Blob; after: Blob | null; width: number; height: number }
  | { id: number; ok: true; report: CleanReport | null }
  | { id: number; ok: true; bytes: ArrayBuffer }
  | { id: number; ok: true }
  | { id: number; ok: false; error: string; userError?: boolean };

export type WorkerRequest = ExportRequest | EditRequest | RenderRequest | PagesRequest | OcrPdfRequest | CleanRequest;

/**
 * How a rendered page is handed back. Printing takes the default (JPEG 0.92);
 * Xuất thành ảnh picks the format, a quality for JPEG and WebP, grey, and
 * the resolution written into the file. TIFF comes back as compressed
 * strips (tiff-write.ts), put together into a file by the page.
 */
export interface PageEncoding {
  /** rgba: the pixels themselves, for OCR */
  format: 'png' | 'jpeg' | 'webp' | 'tiff' | 'rgba';
  /** 0–1, JPEG and WebP */
  quality?: number;
  gray?: boolean;
}

export type PagesResponse = { id: number; ok: true; bytes: ArrayBuffer; ms: number } | { id: number; ok: false; error: string; userError?: boolean };

export type ExportResponse =
  | { id: number; ok: true; bytes: ArrayBuffer; report: FinalizeReport; ms: number }
  | { id: number; ok: false; error: string; userError?: boolean };

export type EditResponse =
  | { id: number; ok: true; session: number }
  | { id: number; ok: true; lines: TextLine[] }
  | { id: number; ok: true; bytes: ArrayBuffer; report: EditReport; ms: number }
  | { id: number; ok: true; bytes: ArrayBuffer; marks: MarkReport; ms: number }
  | { id: number; ok: true; bytes: ArrayBuffer; move: MoveReport; ms: number }
  | { id: number; ok: true; pageMarks: PageMark[] }
  | { id: number; ok: true; report: MarkReport }
  | { id: number; ok: true; bytes: ArrayBuffer }
  | { id: number; ok: true }
  | { id: number; ok: false; error: string; userError?: boolean };

export type RenderResponse =
  | { id: number; ok: true; session: number; pages: { w: number; h: number }[]; infos: PageInfo[] }
  | { id: number; ok: true; image: Blob; width: number; height: number }
  | { id: number; ok: true; tiff: TiffPage; width: number; height: number }
  | { id: number; ok: true; rgba: ArrayBuffer; width: number; height: number }
  | { id: number; ok: true; scan: PageScan }
  | { id: number; ok: true }
  | { id: number; ok: false; error: string; userError?: boolean };

let mod: Promise<WrappedPdfiumModule> | null = null;
const fontCache = new Map<string, Promise<Uint8Array>>();

/** The PDFium module, loaded once; a failed load is forgotten so the next request tries again. */
function module(wasmUrl: string) {
  mod ??= load(wasmUrl).catch((e) => {
    mod = null;
    throw e;
  });
  return mod;
}

async function load(wasmUrl: string) {
  const res = await fetch(wasmUrl);
  if (!res.ok) throw new Error(`PDFium WASM: HTTP ${res.status}`);
  const m = await init({ wasmBinary: await res.arrayBuffer() });
  m.PDFiumExt_Init();
  return m;
}

function fontBytes(url: string) {
  let f = fontCache.get(url);
  if (!f) {
    f = fetch(url).then(async (r) => {
      if (!r.ok) throw new Error(`font: HTTP ${r.status}`);
      return new Uint8Array(await r.arrayBuffer());
    });
    f.catch(() => fontCache.delete(url));
    fontCache.set(url, f);
  }
  return f;
}

interface Session {
  m: WrappedPdfiumModule;
  doc: number;
  srcPtr: number;
  editor: TextEditor;
}
const sessions = new Map<number, Session>();
let nextSession = 1;

function save(m: WrappedPdfiumModule, doc: number): ArrayBuffer {
  const w = new Wasm(m);
  const writer = m.PDFiumExt_OpenFileWriter();
  try {
    if (!m.PDFiumExt_SaveAsCopy(doc, writer)) throw new Error('PDFiumExt_SaveAsCopy failed');
    const size = m.PDFiumExt_GetFileWriterSize(writer);
    const ptr = w.malloc(size);
    try {
      m.PDFiumExt_GetFileWriterData(writer, ptr, size);
      const out = new ArrayBuffer(size);
      new Uint8Array(out).set(w.heap.subarray(ptr, ptr + size));
      return out;
    } finally {
      w.free(ptr);
    }
  } finally {
    m.PDFiumExt_CloseFileWriter(writer);
  }
}

function closeSession(id: number) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  s.editor.dispose();
  s.m.FPDF_CloseDocument(s.doc);
  new Wasm(s.m).free(s.srcPtr);
}

const post = (msg: ExportResponse | EditResponse | RenderResponse | PagesResponse | OcrPdfResponse | CleanResponse, transfer: Transferable[] = []) =>
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, transfer);

async function handleEdit(req: EditRequest) {
  if (req.kind === 'edit-open') {
    const [m, regular, bold] = await Promise.all([module(req.wasmUrl), fontBytes(req.fontUrl), fontBytes(req.boldFontUrl)]);
    const w = new Wasm(m);
    const bytes = new Uint8Array(req.bytes);
    const srcPtr = w.copyIn(bytes);
    const doc = m.FPDF_LoadMemDocument(srcPtr, bytes.byteLength, '');
    if (!doc) {
      w.free(srcPtr);
      throw new Error(`PDFium không mở được tài liệu (mã lỗi ${m.FPDF_GetLastError()})`);
    }
    const session = nextSession++;
    sessions.set(session, { m, doc, srcPtr, editor: new TextEditor(m, doc, { regular, bold }) });
    return post({ id: req.id, ok: true, session });
  }
  if (req.kind === 'edit-close') {
    closeSession(req.session);
    return post({ id: req.id, ok: true });
  }
  const s = sessions.get(req.session);
  if (!s) throw new TextEditError('Phiên sửa chữ đã đóng, hãy chọn lại dòng.');
  if (req.kind === 'edit-lines') return post({ id: req.id, ok: true, lines: s.editor.lines(req.pageIndex) });
  if (req.kind === 'edit-marks') return post({ id: req.id, ok: true, pageMarks: s.editor.pageMarks(req.pageIndex) });
  if (req.kind === 'edit-unmark-page') return post({ id: req.id, ok: true, report: s.editor.removeAllMarks(req.pageIndex, req.colors) });
  if (req.kind === 'edit-save') {
    const bytes = save(s.m, s.doc);
    return post({ id: req.id, ok: true, bytes }, [bytes]);
  }
  const t0 = performance.now();
  if (req.kind === 'edit-move') {
    const move = s.editor.moveLine(req.pageIndex, req.key, req.dx, req.dy);
    const bytes = save(s.m, s.doc);
    return post({ id: req.id, ok: true, bytes, move, ms: performance.now() - t0 }, [bytes]);
  }
  if (req.kind === 'edit-unmark') {
    const marks = s.editor.removeMarks(req.pageIndex, req.key);
    const bytes = save(s.m, s.doc);
    return post({ id: req.id, ok: true, bytes, marks, ms: performance.now() - t0 }, [bytes]);
  }
  const report = s.editor.replaceLine(req.pageIndex, req.key, req.text);
  const bytes = save(s.m, s.doc);
  post({ id: req.id, ok: true, bytes, report, ms: performance.now() - t0 }, [bytes]);
}

// ---- printing ---------------------------------------------------------------

interface RenderDoc {
  m: WrappedPdfiumModule;
  doc: number;
  srcPtr: number;
}
const renderDocs = new Map<number, RenderDoc>();

/** PDFium render flags: draw annotations; write RGBA (not BGRA) for ImageData. */
const FPDF_ANNOT = 0x01;
const FPDF_REVERSE_BYTE_ORDER = 0x10;

/**
 * One page at `dpi`, as the reader sees it: annotations drawn from their
 * appearance, the page's /Rotate applied (FPDF_GetPageWidthF and the render
 * both follow it), white paper.
 */
async function renderPage(m: WrappedPdfiumModule, doc: number, pageIndex: number, dpi: number, unrotated = false, encode?: PageEncoding, rotation?: number) {
  const page = m.FPDF_LoadPage(doc, pageIndex);
  if (!page) throw new Error(`Không đọc được trang ${pageIndex + 1}.`);
  let img: ImageData;
  try {
    // unrotated: turned back by the page's own /Rotate (render rotation adds to it);
    // rotation: turned to these absolute quarter turns, as the reader shows the page
    const own = ((m.FPDFPage_GetRotation(page) % 4) + 4) % 4;
    const back = rotation !== undefined ? (((rotation - own) % 4) + 4) % 4 : unrotated ? (4 - own) % 4 : 0;
    const sw = m.FPDF_GetPageWidthF(page), sh = m.FPDF_GetPageHeightF(page);
    const [pw, ph] = back % 2 ? [sh, sw] : [sw, sh];
    const width = Math.max(1, Math.round((pw * dpi) / 72));
    const height = Math.max(1, Math.round((ph * dpi) / 72));
    const bmp = m.FPDFBitmap_Create(width, height, 1);
    if (!bmp) throw new Error(`Không đủ bộ nhớ để dựng trang ${pageIndex + 1}.`);
    try {
      m.FPDFBitmap_FillRect(bmp, 0, 0, width, height, 0xffffffff);
      m.FPDF_RenderPageBitmap(bmp, page, 0, 0, width, height, back, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
      const w = new Wasm(m);
      const ptr = m.FPDFBitmap_GetBuffer(bmp);
      const stride = m.FPDFBitmap_GetStride(bmp);
      img = new ImageData(width, height);
      const heap = w.heap;
      for (let y = 0; y < height; y++) img.data.set(heap.subarray(ptr + y * stride, ptr + y * stride + width * 4), y * width * 4);
    } finally {
      m.FPDFBitmap_Destroy(bmp);
    }
  } finally {
    m.FPDF_ClosePage(page);
  }
  // Encoding waits; the page and the bitmap are gone by then, so a
  // render-close handled meanwhile cannot free anything still in use.
  if (!encode) {
    const canvas = new OffscreenCanvas(img.width, img.height);
    canvas.getContext('2d')!.putImageData(img, 0, 0);
    const image = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
    return { image, width: img.width, height: img.height };
  }
  if (encode.format === 'tiff') {
    const tiff = tiffPage(img.data, img.width, img.height, { gray: encode.gray, dpi });
    return { tiff, width: img.width, height: img.height };
  }
  if (encode.format === 'rgba') return { rgba: img.data.buffer as ArrayBuffer, width: img.width, height: img.height };
  if (encode.gray) {
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = lumaOf(d[i], d[i + 1], d[i + 2]) | 0;
  }
  const canvas = new OffscreenCanvas(img.width, img.height);
  canvas.getContext('2d')!.putImageData(img, 0, 0);
  const type = `image/${encode.format}`;
  const quality = encode.format === 'png' ? undefined : Math.min(1, Math.max(0.3, encode.quality ?? 0.9));
  const blob = await canvas.convertToBlob({ type, quality });
  // a browser that cannot write the format gives PNG instead: say so rather than mislabel the file
  if (blob.type !== type) throw new Error(`Máy này không tạo được ảnh ${encode.format.toUpperCase()}.`);
  let bytes: Uint8Array = new Uint8Array(await blob.arrayBuffer());
  if (encode.format === 'png') bytes = pngWithDpi(bytes, dpi);
  else if (encode.format === 'jpeg') bytes = jpegWithDpi(bytes, dpi);
  return { image: new Blob([bytes as BlobPart], { type }), width: img.width, height: img.height };
}

function closeRender(id: number) {
  const r = renderDocs.get(id);
  if (!r) return;
  renderDocs.delete(id);
  r.m.FPDF_CloseDocument(r.doc);
  new Wasm(r.m).free(r.srcPtr);
}

async function handleRender(req: RenderRequest) {
  if (req.kind === 'render-open') {
    const m = await module(req.wasmUrl);
    const w = new Wasm(m);
    const bytes = new Uint8Array(req.bytes);
    const srcPtr = w.copyIn(bytes);
    const doc = m.FPDF_LoadMemDocument(srcPtr, bytes.byteLength, '');
    if (!doc) {
      w.free(srcPtr);
      throw new Error(`PDFium không mở được tài liệu (mã lỗi ${m.FPDF_GetLastError()})`);
    }
    const pages: { w: number; h: number }[] = [];
    const n = m.FPDF_GetPageCount(doc);
    for (let i = 0; i < n; i++) {
      const page = m.FPDF_LoadPage(doc, i);
      pages.push(page ? { w: m.FPDF_GetPageWidthF(page), h: m.FPDF_GetPageHeightF(page) } : { w: 595.28, h: 841.89 });
      if (page) m.FPDF_ClosePage(page);
    }
    const session = nextSession++;
    renderDocs.set(session, { m, doc, srcPtr });
    return post({ id: req.id, ok: true, session, pages, infos: pageInfos(m, doc) });
  }
  if (req.kind === 'render-close') {
    closeRender(req.session);
    return post({ id: req.id, ok: true });
  }
  const r = renderDocs.get(req.session);
  if (!r) throw new Error('Bản in đã bị hủy.');
  if (req.kind === 'render-scan') return post({ id: req.id, ok: true, scan: pageScan(r.m, r.doc, req.pageIndex) });
  const out = await renderPage(r.m, r.doc, req.pageIndex, req.dpi, req.unrotated, req.encode);
  const transfer = 'tiff' in out && out.tiff ? out.tiff.strips.map((x) => x.buffer as ArrayBuffer) : 'rgba' in out && out.rgba ? [out.rgba] : [];
  post({ id: req.id, ok: true, ...out }, transfer);
}

async function handlePages(req: PagesRequest) {
  const m = await module(req.wasmUrl);
  const t0 = performance.now();
  let out: Uint8Array;
  if (req.mode === 'new') {
    // a file that leaves the app: finished like an export (ezPDF's text boxes
    // drawn with the embedded Vietnamese font, so every viewer shows them)
    const raw = assembleNew(m, new Uint8Array(req.bytes), req.extras.map((e) => new Uint8Array(e)), req.plan);
    out = (await finalizeExport(m, raw, { font: await fontBytes(req.fontUrl) })).bytes;
  } else out = assembleInPlace(m, new Uint8Array(req.bytes), req.extras.map((e) => new Uint8Array(e)), req.plan);
  const bytes = out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
  post({ id: req.id, ok: true, bytes, ms: performance.now() - t0 }, [bytes]);
}

async function handleOcrPdf(req: OcrPdfRequest) {
  const [m, font] = await Promise.all([module(req.wasmUrl), fontBytes(req.fontUrl)]);
  const w = new Wasm(m);
  const bytes = new Uint8Array(req.bytes);
  const srcPtr = w.copyIn(bytes);
  const doc = m.FPDF_LoadMemDocument(srcPtr, bytes.byteLength, '');
  if (!doc) {
    w.free(srcPtr);
    throw new Error(`PDFium không mở được tài liệu (mã lỗi ${m.FPDF_GetLastError()})`);
  }
  try {
    const report = addTextLayer(m, doc, req.pages, font);
    try {
      const out = save(m, doc);
      post({ id: req.id, ok: true, bytes: out, words: report.words }, [out]);
    } finally {
      m.FPDFFont_Close(report.font);
    }
  } finally {
    m.FPDF_CloseDocument(doc);
    w.free(srcPtr);
  }
}

// ---- "Làm sáng bản quét" -------------------------------------------------------

interface CleanSession {
  m: WrappedPdfiumModule;
  srcPtr: number;
  len: number;
  /** the working copy the pages are cleaned in, opened on the first page */
  doc: number;
  /** requests still running (a JPEG being made): closing waits for them */
  busy: number;
  closing: boolean;
}
const cleanDocs = new Map<number, CleanSession>();

async function encodeJpeg(img: Img): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(img.width, img.height);
  canvas.getContext('2d')!.putImageData(new ImageData(img.data as Uint8ClampedArray<ArrayBuffer>, img.width, img.height), 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  if (blob.type !== 'image/jpeg') throw new Error('Máy này không tạo được ảnh JPEG.');
  return new Uint8Array(await blob.arrayBuffer());
}

function loadCopy(s: CleanSession) {
  const doc = s.m.FPDF_LoadMemDocument(s.srcPtr, s.len, '');
  if (!doc) throw new Error(`PDFium không mở được tài liệu (mã lỗi ${s.m.FPDF_GetLastError()})`);
  return doc;
}

function closeClean(id: number) {
  const s = cleanDocs.get(id);
  if (!s) return;
  s.closing = true;
  if (s.busy) return; // the running request closes it when it ends
  cleanDocs.delete(id);
  if (s.doc) s.m.FPDF_CloseDocument(s.doc);
  new Wasm(s.m).free(s.srcPtr);
}

async function handleClean(req: CleanRequest) {
  if (req.kind === 'clean-open') {
    const m = await module(req.wasmUrl);
    const w = new Wasm(m);
    const bytes = new Uint8Array(req.bytes);
    const srcPtr = w.copyIn(bytes);
    const s: CleanSession = { m, srcPtr, len: bytes.byteLength, doc: 0, busy: 0, closing: false };
    let probe = 0;
    try {
      probe = loadCopy(s);
    } catch (e) {
      w.free(srcPtr);
      throw e;
    }
    try {
      const pages = scanPages(m, probe);
      const session = nextSession++;
      cleanDocs.set(session, s);
      return post({ id: req.id, ok: true, session, pages });
    } finally {
      m.FPDF_CloseDocument(probe);
    }
  }
  if (req.kind === 'clean-close') {
    closeClean(req.session);
    return post({ id: req.id, ok: true });
  }
  const s = cleanDocs.get(req.session);
  if (!s || s.closing) throw new ScanCleanError('Việc làm sáng đã dừng.');
  s.busy++;
  try {
    if (req.kind === 'clean-preview') {
      // a scratch copy: drawn, cleaned, drawn again, closed
      const doc = loadCopy(s);
      try {
        const before = await renderPage(s.m, doc, req.pageIndex, req.dpi, false, undefined, req.rotation);
        const report = await cleanPage(s.m, doc, req.pageIndex, req.filter, encodeJpeg);
        const after = report ? await renderPage(s.m, doc, req.pageIndex, req.dpi, false, undefined, req.rotation) : null;
        return post({ id: req.id, ok: true, before: before.image!, after: after?.image ?? null, width: before.width, height: before.height });
      } finally {
        s.m.FPDF_CloseDocument(doc);
      }
    }
    if (req.kind === 'clean-page') {
      s.doc ||= loadCopy(s);
      return post({ id: req.id, ok: true, report: await cleanPage(s.m, s.doc, req.pageIndex, req.filter, encodeJpeg) });
    }
    s.doc ||= loadCopy(s);
    const bytes = save(s.m, s.doc);
    return post({ id: req.id, ok: true, bytes }, [bytes]);
  } finally {
    s.busy--;
    if (s.closing && !s.busy) closeClean(req.session);
  }
}

self.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const req = e.data;
  if (req.kind === 'clean-open' || req.kind === 'clean-preview' || req.kind === 'clean-page' || req.kind === 'clean-save' || req.kind === 'clean-close') {
    try {
      await handleClean(req);
    } catch (err) {
      post({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err), userError: err instanceof ScanCleanError });
    }
    return;
  }
  if (req.kind === 'ocr-pdf') {
    try {
      await handleOcrPdf(req);
    } catch (err) {
      post({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  if (req.kind === 'pages-build') {
    try {
      await handlePages(req);
    } catch (err) {
      post({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err), userError: err instanceof PageOpsError });
    }
    return;
  }
  if (req.kind === 'render-open' || req.kind === 'render-page' || req.kind === 'render-scan' || req.kind === 'render-close') {
    try {
      await handleRender(req);
    } catch (err) {
      post({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  if (req.kind !== undefined && req.kind !== 'export') {
    try {
      await handleEdit(req as EditRequest);
    } catch (err) {
      post({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err), userError: err instanceof TextEditError });
    }
    return;
  }
  const { id, bytes, wasmUrl, fontUrl, pageRotations } = req as ExportRequest;
  try {
    const [m, f] = await Promise.all([module(wasmUrl), fontBytes(fontUrl)]);
    const t0 = performance.now();
    const out = await finalizeExport(m, new Uint8Array(bytes), { font: f, pageRotations });
    const buf = out.bytes.buffer.slice(out.bytes.byteOffset, out.bytes.byteOffset + out.bytes.byteLength) as ArrayBuffer;
    post({ id, ok: true, bytes: buf, report: out.report, ms: performance.now() - t0 }, [buf]);
  } catch (err) {
    if (!sessions.size && !renderDocs.size && !cleanDocs.size) mod = null; // retry from scratch next time
    post({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
