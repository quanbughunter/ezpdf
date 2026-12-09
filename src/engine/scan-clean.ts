/**
 * "Làm sáng bản quét": the pictures a scanner or a phone put in a PDF are
 * run through the scan filters (src/scan/filters.ts, the same "Màu sạch",
 * "Làm sáng", "Xám", "Đen trắng" as when scanning in ezPDF) and put back in
 * their place, so a grey copy prints on white paper.
 *
 * Only the picture's own pixels change. The image object stays where it is
 * in the page, at the same size and position, with everything else on the
 * page untouched: a scanner's OCR text layer, ezPDF's notes, real text and
 * drawings. PDFium decodes the picture (FPDFImageObj_GetBitmap: the stored
 * pixels, colour converted, without the page's matrix), the filter runs on
 * them, and the result goes back as JPEG (FPDFImageObj_LoadJpegFileInline)
 * or, for black and white, as lossless grey (FPDFImageObj_SetBitmap, Flate
 * when saved). The page's content is then written again
 * (FPDFPage_GenerateContent), which also drops the old picture from the
 * page's resources, so the saved file does not carry both.
 *
 * A page counts as scanned when pictures of 8 bits or more cover at least
 * half of it (one picture, or strips; each strip a sixth of the page or
 * more). Pictures of one bit per pixel (fax, JBIG2, CCITT) are black on
 * white already and are left alone, as are pages of real text and small
 * pictures (a logo, a photo in a report).
 *
 * Runs in ezPDF's export worker (and in Node for the tests): the document
 * never leaves the device.
 */
import type { WrappedPdfiumModule } from '@embedpdf/pdfium';
import { blackWhite, brighten, clean, gray } from '../scan/filters';
import type { Img } from '../scan/process';
import { Wasm } from './wasm';

/** The filters this offers (the scanner's "Gốc" makes no sense here). */
export type CleanFilter = 'clean' | 'brighten' | 'gray' | 'bw';
export const CLEAN_FILTERS: readonly CleanFilter[] = ['clean', 'brighten', 'gray', 'bw'];

export interface ScanPageInfo {
  index: number;
  /** page size in points, its /Rotate applied */
  w: number;
  h: number;
  /** pictures of this page that would be cleaned */
  pictures: number;
  /** share of the page they cover (0–1) */
  cover: number;
  /** pixels of the biggest of them, and its resolution on the page */
  width: number;
  height: number;
  dpi: number;
  /** why the page is not a scan, when it is not */
  why?: 'no-picture' | 'small' | 'bilevel';
}

export interface CleanReport {
  index: number;
  /** pictures replaced */
  pictures: number;
  /** total bytes of the new pictures as stored */
  bytes: number;
  /** pixels after filtering (the biggest picture); smaller than read when it was scaled down */
  width: number;
  height: number;
  /** the biggest picture had more pixels than MAX_PIXELS and was scaled down */
  scaled: boolean;
  ms: number;
}

/** Encodes a filtered picture as JPEG (the worker: OffscreenCanvas; tests: Pillow). */
export type JpegEncoder = (img: Img) => Promise<Uint8Array>;

const FPDF_PAGEOBJ_IMAGE = 3;
/** a picture alone, or the strips of one, must cover this much of the page */
const PAGE_COVER = 0.5;
/** a strip counts from this share of the page */
const STRIP_COVER = 1 / 6;
/**
 * Pictures with more pixels are scaled down to this before filtering: an A4
 * page at about 400 dpi. Canvases on iPhone stop at 16.7 million pixels, and
 * the filter needs about 20 bytes per pixel while it runs.
 */
export const MAX_PIXELS = 16e6;
/** bigger than this is not even decoded (a single picture of hundreds of megabytes) */
const READ_LIMIT = 80e6;

export class ScanCleanError extends Error {}

interface Picture {
  obj: number;
  width: number;
  height: number;
  cover: number;
  bits: number;
  dpi: number;
}

function pictures(m: WrappedPdfiumModule, page: number): { found: Picture[]; pageArea: number } {
  const w = new Wasm(m);
  const pw = m.FPDF_GetPageWidthF(page), ph = m.FPDF_GetPageHeightF(page);
  const pageArea = Math.max(1, pw * ph);
  const found: Picture[] = [];
  const count = m.FPDFPage_CountObjects(page);
  for (let i = 0; i < count; i++) {
    const obj = m.FPDFPage_GetObject(page, i);
    if (m.FPDFPageObj_GetType(obj) !== FPDF_PAGEOBJ_IMAGE) continue;
    w.withScratch(32, (p) => {
      if (!m.FPDFImageObj_GetImagePixelSize(obj, p, p + 4)) return;
      const width = w.i32(p) >>> 0, height = w.i32(p + 4) >>> 0;
      if (!width || !height) return;
      if (!m.FPDFPageObj_GetBounds(obj, p + 8, p + 12, p + 16, p + 20)) return;
      const bw = w.f32(p + 16) - w.f32(p + 8), bh = w.f32(p + 20) - w.f32(p + 12);
      if (bw <= 0 || bh <= 0) return;
      // FPDF_IMAGEOBJ_METADATA: width, height, hdpi, vdpi, bits_per_pixel, colorspace, marked id
      const meta = w.malloc(28);
      let bits = 8;
      try {
        w.heap.fill(0, meta, meta + 28);
        if (m.FPDFImageObj_GetImageMetadata(obj, page, meta)) bits = w.i32(meta + 16) >>> 0;
      } finally {
        w.free(meta);
      }
      found.push({
        obj,
        width,
        height,
        cover: Math.min(1, (bw * bh) / pageArea),
        bits,
        // a picture may be turned on the page: long side against long side
        dpi: Math.round((Math.max(width, height) / Math.max(bw, bh)) * 72),
      });
    });
  }
  return { found, pageArea };
}

/** The pictures of a page that make it a scan, or why there are none. */
function scanOf(m: WrappedPdfiumModule, page: number): { use: Picture[]; why?: ScanPageInfo['why'] } {
  const { found } = pictures(m, page);
  if (!found.length) return { use: [], why: 'no-picture' };
  const big = found.filter((p) => p.cover >= STRIP_COVER);
  const grey = big.filter((p) => p.bits >= 8);
  const cover = grey.reduce((s, p) => s + p.cover, 0);
  if (cover >= PAGE_COVER) return { use: grey };
  // big enough, but only black and white pictures: nothing to brighten
  if (big.reduce((s, p) => s + p.cover, 0) >= PAGE_COVER) return { use: [], why: 'bilevel' };
  return { use: [], why: 'small' };
}

/** What every page holds: scanned or not, and how. */
export function scanPages(m: WrappedPdfiumModule, doc: number): ScanPageInfo[] {
  const out: ScanPageInfo[] = [];
  const n = m.FPDF_GetPageCount(doc);
  for (let index = 0; index < n; index++) {
    const page = m.FPDF_LoadPage(doc, index);
    if (!page) {
      out.push({ index, w: 595.28, h: 841.89, pictures: 0, cover: 0, width: 0, height: 0, dpi: 0, why: 'no-picture' });
      continue;
    }
    try {
      const { use, why } = scanOf(m, page);
      const top = use.reduce<Picture | null>((a, p) => (!a || p.width * p.height > a.width * a.height ? p : a), null);
      out.push({
        index,
        w: Math.round(m.FPDF_GetPageWidthF(page) * 100) / 100,
        h: Math.round(m.FPDF_GetPageHeightF(page) * 100) / 100,
        pictures: use.length,
        cover: Math.round(use.reduce((s, p) => s + p.cover, 0) * 1000) / 1000,
        width: top?.width ?? 0,
        height: top?.height ?? 0,
        dpi: top?.dpi ?? 0,
        ...(why ? { why } : {}),
      });
    } finally {
      m.FPDF_ClosePage(page);
    }
  }
  return out;
}

/** FPDFBitmap formats */
const GRAY = 1, BGR = 2, BGRX = 3, BGRA = 4;

/** The picture's stored pixels as RGBA (colour converted by PDFium), or null. */
function readPicture(m: WrappedPdfiumModule, obj: number): Img | null {
  const bmp = m.FPDFImageObj_GetBitmap(obj);
  if (!bmp) return null;
  try {
    const fmt = m.FPDFBitmap_GetFormat(bmp);
    const width = m.FPDFBitmap_GetWidth(bmp), height = m.FPDFBitmap_GetHeight(bmp);
    const stride = m.FPDFBitmap_GetStride(bmp);
    const bpp = fmt === GRAY ? 1 : fmt === BGR ? 3 : fmt === BGRX || fmt === BGRA ? 4 : 0;
    if (!bpp || !width || !height) return null;
    const ptr = m.FPDFBitmap_GetBuffer(bmp);
    const data = new Uint8ClampedArray(width * height * 4);
    const heap = new Wasm(m).heap;
    for (let y = 0; y < height; y++) {
      let s = ptr + y * stride, o = y * width * 4;
      if (bpp === 1) {
        for (let x = 0; x < width; x++, s++, o += 4) {
          data[o] = data[o + 1] = data[o + 2] = heap[s];
          data[o + 3] = 255;
        }
      } else {
        for (let x = 0; x < width; x++, s += bpp, o += 4) {
          data[o] = heap[s + 2];
          data[o + 1] = heap[s + 1];
          data[o + 2] = heap[s];
          data[o + 3] = 255;
        }
      }
    }
    return { width, height, data };
  } finally {
    m.FPDFBitmap_Destroy(bmp);
  }
}

/** Area average down to at most `max` pixels (aspect kept). */
export function fitPixels(img: Img, max: number): Img {
  const n = img.width * img.height;
  if (n <= max) return img;
  const k = Math.sqrt(max / n);
  const w = Math.max(1, Math.floor(img.width * k)), h = Math.max(1, Math.floor(img.height * k));
  const out = new Uint8ClampedArray(w * h * 4);
  const W = img.width, H = img.height, d = img.data;
  for (let y = 0; y < h; y++) {
    const ya = Math.floor((y * H) / h), yb = Math.max(ya + 1, Math.floor(((y + 1) * H) / h));
    for (let x = 0; x < w; x++) {
      const xa = Math.floor((x * W) / w), xb = Math.max(xa + 1, Math.floor(((x + 1) * W) / w));
      let r = 0, g = 0, b = 0;
      for (let yy = ya; yy < yb; yy++) {
        for (let xx = xa, i = (yy * W + xa) * 4; xx < xb; xx++, i += 4) {
          r += d[i];
          g += d[i + 1];
          b += d[i + 2];
        }
      }
      const c = 1 / ((yb - ya) * (xb - xa)), o = (y * w + x) * 4;
      out[o] = r * c;
      out[o + 1] = g * c;
      out[o + 2] = b * c;
      out[o + 3] = 255;
    }
  }
  return { width: w, height: h, data: out };
}

export function applyFilter(img: Img, filter: CleanFilter): Img {
  switch (filter) {
    case 'clean':
      return clean(img);
    case 'brighten':
      return brighten(img);
    case 'gray':
      return gray(img);
    case 'bw':
      return blackWhite(img);
  }
}

/** The JPEG goes in through PDFium's file access: a callback reading from a copy on the heap. */
function loadJpeg(m: WrappedPdfiumModule, page: number, obj: number, jpeg: Uint8Array): boolean {
  const w = new Wasm(m);
  const p = m.pdfium as unknown as {
    addFunction: (f: (...a: number[]) => number, sig: string) => number;
    removeFunction: (f: number) => void;
    setValue: (ptr: number, v: number, t: string) => void;
  };
  const data = w.copyIn(jpeg);
  const len = jpeg.byteLength;
  // int GetBlock(void* param, unsigned long position, unsigned char* buf, unsigned long size)
  const getBlock = p.addFunction((_param: number, pos: number, buf: number, size: number) => {
    pos >>>= 0;
    size >>>= 0;
    if (pos + size > len) return 0;
    const heap = w.heap;
    heap.copyWithin(buf, data + pos, data + pos + size);
    return 1;
  }, 'iiiii');
  // FPDF_FILEACCESS { unsigned long m_FileLen; GetBlock*; void* m_Param }, and the page array
  const access = w.malloc(16);
  try {
    p.setValue(access, len, 'i32');
    p.setValue(access + 4, getBlock, 'i32');
    p.setValue(access + 8, 0, 'i32');
    p.setValue(access + 12, page, 'i32');
    return !!m.FPDFImageObj_LoadJpegFileInline(access + 12, 1, obj, access);
  } finally {
    w.free(access);
    p.removeFunction(getBlock);
    w.free(data);
  }
}

/** A grey picture (black and white) back in, lossless: PDFium stores it Flate-compressed. */
function setGrey(m: WrappedPdfiumModule, page: number, obj: number, img: Img): number {
  const w = new Wasm(m);
  const { width, height, data } = img;
  const stride = (width + 3) & ~3;
  const buf = w.malloc(stride * height);
  try {
    const heap = w.heap;
    for (let y = 0; y < height; y++) for (let x = 0, o = y * width * 4, s = buf + y * stride; x < width; x++, o += 4) heap[s + x] = data[o + 1];
    const bmp = m.FPDFBitmap_CreateEx(width, height, GRAY, buf, stride);
    if (!bmp) return 0;
    try {
      return w.withScratch(4, (pages) => {
        w.p.setValue(pages, page, 'i32');
        return m.FPDFImageObj_SetBitmap(pages, 1, obj, bmp) ? stride * height : 0;
      });
    } finally {
      m.FPDFBitmap_Destroy(bmp);
    }
  } finally {
    w.free(buf);
  }
}

/**
 * Cleans the scanned pictures of one page of `doc` in place. Returns null
 * when the page is not a scan (nothing changed).
 */
export async function cleanPage(m: WrappedPdfiumModule, doc: number, index: number, filter: CleanFilter, encode: JpegEncoder): Promise<CleanReport | null> {
  const t0 = performance.now();
  const page = m.FPDF_LoadPage(doc, index);
  if (!page) throw new ScanCleanError(`Không đọc được trang ${index + 1}.`);
  try {
    const { use } = scanOf(m, page);
    if (!use.length) return null;
    let bytes = 0, done = 0, width = 0, height = 0, scaled = false;
    for (const pic of use) {
      if (pic.width * pic.height > READ_LIMIT) throw new ScanCleanError(`Ảnh quét ở trang ${index + 1} quá lớn (${pic.width} × ${pic.height} điểm ảnh).`);
      const read = readPicture(m, pic.obj);
      if (!read) throw new ScanCleanError(`Không đọc được ảnh quét ở trang ${index + 1}.`);
      const src = fitPixels(read, MAX_PIXELS);
      const out = applyFilter(src, filter);
      if (out.width * out.height > width * height) {
        width = out.width;
        height = out.height;
        scaled = src !== read;
      }
      if (filter === 'bw') {
        const n = setGrey(m, page, pic.obj, out);
        if (!n) throw new ScanCleanError(`Không ghi được ảnh mới vào trang ${index + 1}.`);
        bytes += n;
      } else {
        const jpeg = await encode(out);
        if (!loadJpeg(m, page, pic.obj, jpeg)) throw new ScanCleanError(`Không ghi được ảnh mới vào trang ${index + 1}.`);
        bytes += jpeg.byteLength;
      }
      done++;
    }
    if (!m.FPDFPage_GenerateContent(page)) throw new Error('FPDFPage_GenerateContent failed');
    return { index, pictures: done, bytes, width, height, scaled, ms: Math.round(performance.now() - t0) };
  } finally {
    m.FPDF_ClosePage(page);
  }
}
