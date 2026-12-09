/**
 * "Làm sáng bản quét": a PDF made from a scanner or a phone, grey all over,
 * becomes white paper with its print, stamps and colours kept, so it prints
 * clean. One button, a preview of the page before and after, and the scan
 * filters ezPDF scans with ("Màu sạch" by default).
 *
 * Opening the dialog sends a copy of the document (with ezPDF's notes
 * committed) to the export worker, which says which pages are scans
 * (scan-clean.ts). The page in view (or the first scanned one) is shown
 * before and after; the user picks a filter and pages, and the pages are
 * cleaned one by one in the worker's copy. The result replaces the document
 * in one undo step, and a notice offers to print it. Only the scanned
 * pictures change; text, notes and other pages stay as they are. Nothing
 * leaves the device.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, SunMedium } from 'lucide-react';
import { useDocumentState } from '@embedpdf/core/react';
import { useScroll } from '@embedpdf/plugin-scroll/react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { cleanScanPage, closeCleanSession, openCleanSession, previewClean, saveCleaned, UserFacingError } from '@/engine/export-client';
import { CLEAN_FILTERS, type CleanFilter, type ScanPageInfo } from '@/engine/scan-clean';
import { parseRanges } from '../pages/ranges';
import { carryNotice } from '../output-actions';
import type { DocumentSession } from '../use-document-session';

const FILTERS: Record<CleanFilter, { name: string; about: string }> = {
  clean: { name: 'Màu sạch', about: 'Nền trắng tinh, chữ đậm rõ. Con dấu, chữ màu, ảnh giữ nguyên màu.' },
  brighten: { name: 'Làm sáng', about: 'Bỏ nền xám và bóng tối, giữ mọi nét mờ; giấy hơi ngà, tự nhiên.' },
  gray: { name: 'Xám', about: 'Như Màu sạch, nhưng thành các sắc xám.' },
  bw: { name: 'Đen trắng', about: 'Chỉ còn đen và trắng, như bản photo. Con dấu cũng thành đen.' },
};

const FILTER_KEY = 'ezpdf.brighten.filter';
const isCleanFilter = (v: unknown): v is CleanFilter => typeof v === 'string' && (CLEAN_FILTERS as readonly string[]).includes(v);
function savedFilter(): CleanFilter {
  try {
    const v = localStorage.getItem(FILTER_KEY);
    return isCleanFilter(v) ? v : 'clean';
  } catch {
    return 'clean';
  }
}
function saveFilter(f: CleanFilter) {
  try {
    localStorage.setItem(FILTER_KEY, f);
  } catch {
    /* private window: only this time */
  }
}

type PageChoice = 'all' | 'current' | 'list';
type Phase =
  | { kind: 'loading' }
  | { kind: 'options' }
  | { kind: 'working'; done: number; total: number }
  | { kind: 'error'; message: string };

interface Preview {
  page: number;
  filter: CleanFilter;
  before: string;
  after: string | null;
  width: number;
  height: number;
}

const message = (e: unknown) => (e instanceof UserFacingError || e instanceof Error ? e.message : String(e));

/** "Trang 2, 5–7" for a few page numbers (1-based), shortened past eight */
function pageList(nums: number[]) {
  const runs: string[] = [];
  for (let i = 0; i < nums.length; ) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    runs.push(j > i ? `${nums[i]}–${nums[j]}` : `${nums[i]}`);
    i = j + 1;
  }
  return runs.length > 8 ? `${runs.slice(0, 8).join(', ')}…` : runs.join(', ');
}

export function BrightenDialog({ documentId, session, onClose }: { documentId: string; session: DocumentSession; onClose: () => void }) {
  const doc = useDocumentState(documentId)?.document;
  const { state: scroll } = useScroll(documentId);
  const total = doc?.pageCount || scroll.totalPages || 0;
  const current = Math.min(Math.max(1, scroll.currentPage || 1), Math.max(1, total));
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [pages, setPages] = useState<ScanPageInfo[] | null>(null);
  const [filter, setFilter] = useState<CleanFilter>(savedFilter);
  const [choice, setChoice] = useState<PageChoice>('all');
  const [list, setList] = useState('');
  const [show, setShow] = useState<'before' | 'after'>('after');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const sessionId = useRef(0);
  const original = useRef<ArrayBuffer | null>(null);
  const stop = useRef(false);
  const alive = useRef(true);
  /** object URLs of the preview images, let go when replaced and when the dialog closes */
  const urls = useRef<string[]>([]);

  // open: a copy of the document, and which of its pages are scans
  useEffect(() => {
    alive.current = true;
    let id = 0;
    (async () => {
      try {
        const bytes = await session.currentBytes();
        if (!alive.current) return;
        original.current = bytes;
        const r = await openCleanSession(bytes);
        id = r.session;
        if (!alive.current) return void closeCleanSession(id);
        sessionId.current = id;
        setPages(r.pages);
        setPhase({ kind: 'options' });
      } catch (e) {
        if (alive.current) setPhase({ kind: 'error', message: message(e) });
      }
    })();
    return () => {
      alive.current = false;
      stop.current = true;
      if (sessionId.current) void closeCleanSession(sessionId.current);
      sessionId.current = 0;
    };
    // once, when the dialog opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const scans = useMemo(() => (pages ?? []).filter((p) => p.pictures > 0).map((p) => p.index), [pages]);
  const isScan = (i: number) => !!pages?.[i]?.pictures;
  // the page shown: the one in view when it is a scan, else the first scan
  const shownPage = isScan(current - 1) ? current - 1 : (scans[0] ?? -1);

  // the preview: redrawn for another filter; a late answer for an older choice is dropped
  useEffect(() => {
    if (phase.kind !== 'options' || shownPage < 0 || !sessionId.current) return;
    if (preview && preview.page === shownPage && preview.filter === filter) return;
    let stale = false;
    const info = pages![shownPage];
    const dpi = Math.min(150, Math.max(30, (1100 * 72) / Math.max(info.w, info.h)));
    const rotation = session.rotations()[shownPage];
    setPreviewError(null);
    previewClean(sessionId.current, shownPage, filter, dpi, rotation).then(
      (r) => {
        if (stale || !alive.current) return;
        urls.current.forEach((u) => URL.revokeObjectURL(u));
        const before = URL.createObjectURL(r.before);
        const after = r.after ? URL.createObjectURL(r.after) : null;
        urls.current = after ? [before, after] : [before];
        setPreview({ page: shownPage, filter, before, after, width: r.width, height: r.height });
      },
      (e) => !stale && alive.current && setPreviewError(message(e)),
    );
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase.kind, shownPage, filter]);
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  const parsed = choice === 'list' ? parseRanges(list, total) : null;
  const chosen: number[] =
    choice === 'all'
      ? Array.from({ length: total }, (_, i) => i)
      : choice === 'current'
        ? [current - 1]
        : parsed?.ok
          ? [...new Set(parsed.parts.flatMap((p) => Array.from({ length: p.to - p.from + 1 }, (_, i) => p.from - 1 + i)))].sort((a, b) => a - b)
          : [];
  const todo = chosen.filter(isScan);
  const left = chosen.filter((i) => !isScan(i)).map((i) => i + 1);

  const pickFilter = (f: CleanFilter) => {
    setFilter(f);
    saveFilter(f);
    setShow('after');
  };

  const go = async () => {
    const id = sessionId.current;
    if (!todo.length || !id || !original.current) return;
    stop.current = false;
    setPhase({ kind: 'working', done: 0, total: todo.length });
    try {
      let done = 0, scaled = 0;
      for (const i of todo) {
        if (stop.current) return;
        const r = await cleanScanPage(id, i, filter);
        if (r?.scaled) scaled++;
        done++;
        if (alive.current) setPhase({ kind: 'working', done, total: todo.length });
      }
      if (stop.current) return;
      const next = await saveCleaned(id);
      if (stop.current || !alive.current) return;
      const previous = original.current;
      onClose();
      await session.replaceContent(next, previous);
      const what = `Đã làm sáng ${done} trang quét (${FILTERS[filter].name}).`;
      const extra = scaled ? ` ${scaled} trang có ảnh quá lớn đã được thu nhỏ còn khoảng 16 triệu điểm ảnh.` : '';
      carryNotice({ text: `${what}${extra} Bấm In để in; Hoàn tác (Ctrl Z) nếu muốn lấy lại ảnh cũ.`, offerPrint: true });
    } catch (e) {
      if (alive.current) setPhase({ kind: 'error', message: message(e) });
    }
  };

  const bilevel = (pages ?? []).filter((p) => p.why === 'bilevel').length;
  const ready = phase.kind === 'options' && pages;

  return (
    <Dialog open onOpenChange={(o) => !o && phase.kind !== 'working' && onClose()}>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[560px]"
        data-testid="brighten-dialog"
        closeTestId="brighten-close"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>Làm sáng bản quét</DialogTitle>
          <DialogDescription>
            Nền xám của trang quét thành giấy trắng, chữ đậm và rõ hơn, nên in ra không còn đen xám. Chỉ ảnh quét thay đổi; chữ, ghi chú và các trang khác giữ nguyên. Bấm Hoàn tác là lấy lại như cũ.
          </DialogDescription>
        </DialogHeader>

        {phase.kind === 'loading' ? (
          <p className="flex items-center gap-2 text-[13px]" data-testid="brighten-loading" role="status">
            <Loader2 className="size-4 animate-spin" /> Đang xem các trang…
          </p>
        ) : phase.kind === 'error' ? (
          <div className="space-y-3 text-[13px]">
            <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-red-900" data-testid="brighten-error">
              Không làm sáng được: {phase.message}
            </p>
            <div className="flex justify-end">
              <Button size="sm" variant="ghost" onClick={onClose}>
                Đóng
              </Button>
            </div>
          </div>
        ) : phase.kind === 'working' ? (
          <div className="space-y-3 text-[13px]" data-testid="brighten-working" role="status">
            <p className="flex items-center gap-2 font-bold">
              <Loader2 className="size-4 animate-spin" /> Đang làm sáng…
            </p>
            <p className="text-muted-foreground tabular-nums" data-testid="brighten-progress">
              Trang {phase.done}/{phase.total}
            </p>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
              <div className="h-full bg-primary transition-[width]" style={{ width: `${phase.total ? Math.round((phase.done / phase.total) * 100) : 0}%` }} />
            </div>
            <div className="flex justify-end">
              <Button
                variant="outline"
                size="sm"
                data-testid="brighten-stop"
                onClick={() => {
                  stop.current = true;
                  onClose();
                }}
              >
                Dừng
              </Button>
            </div>
          </div>
        ) : ready && !scans.length ? (
          <div className="space-y-3 text-[13px]" data-testid="brighten-none">
            <p className="font-bold">Tài liệu này không có trang quét để làm sáng.</p>
            <p className="text-muted-foreground">
              {bilevel
                ? `${bilevel} trang là ảnh quét đen trắng sẵn (như bản fax), in ra đã trắng. Các trang còn lại là chữ thường hoặc chỉ có ảnh nhỏ.`
                : 'Trang quét là trang chỉ có một ảnh chụp hay ảnh scan phủ gần kín trang. Trang chữ thường in ra đã trắng sẵn.'}
            </p>
            <div className="flex justify-end">
              <Button size="sm" onClick={onClose} data-testid="brighten-ok">
                Đóng
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4 text-[13px]">
            <p className="font-bold" data-testid="brighten-found" data-scans={scans.length} data-pages={total}>
              {scans.length === total ? `Cả ${total} trang là trang quét.` : `${scans.length} trong ${total} trang là trang quét (trang ${pageList(scans.map((i) => i + 1))}).`}
            </p>

            <figure className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <figcaption className="text-muted-foreground" data-testid="brighten-preview-page" data-page={shownPage + 1}>
                  Xem trước trang {shownPage + 1}
                </figcaption>
                <div className="flex rounded-md border p-0.5" role="group" aria-label="Xem trước hay sau khi làm sáng">
                  {(['before', 'after'] as const).map((k) => (
                    <button
                      key={k}
                      type="button"
                      aria-pressed={show === k}
                      data-testid={`brighten-show-${k}`}
                      onClick={() => setShow(k)}
                      className="h-7 rounded-[5px] px-3 text-[12px] aria-pressed:bg-primary aria-pressed:text-primary-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      {k === 'before' ? 'Trước' : 'Sau'}
                    </button>
                  ))}
                </div>
              </div>
              <div className="relative flex h-[min(46dvh,420px)] items-center justify-center overflow-hidden rounded-md border bg-canvas">
                {preview && preview.page === shownPage ? (
                  <img
                    src={show === 'before' || !preview.after ? preview.before : preview.after}
                    alt={`Trang ${shownPage + 1} ${show === 'before' ? 'trước' : 'sau'} khi làm sáng`}
                    data-testid="brighten-preview"
                    data-show={show}
                    data-filter={preview.filter}
                    data-ready={preview.filter === filter ? '1' : '0'}
                    className="max-h-full max-w-full object-contain shadow-sm"
                  />
                ) : null}
                {(!preview || preview.page !== shownPage || preview.filter !== filter) && !previewError && (
                  <span className="absolute inset-0 flex items-center justify-center bg-background/40" role="status" aria-label="Đang dựng bản xem trước">
                    <Loader2 className="size-5 animate-spin text-muted-foreground" />
                  </span>
                )}
                {previewError && (
                  <p className="p-3 text-center text-destructive" data-testid="brighten-preview-error">
                    Không xem trước được: {previewError}
                  </p>
                )}
              </div>
            </figure>

            <fieldset>
              <legend className="mb-1.5 font-bold">Kiểu</legend>
              <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Kiểu làm sáng" data-testid="brighten-filters">
                {CLEAN_FILTERS.map((f) => (
                  <button
                    key={f}
                    type="button"
                    role="radio"
                    aria-checked={filter === f}
                    data-testid={`brighten-filter-${f}`}
                    onClick={() => pickFilter(f)}
                    className={cn(
                      'h-8 rounded-full border px-3 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                      filter === f ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-background hover:bg-accent',
                    )}
                  >
                    {FILTERS[f].name}
                  </button>
                ))}
              </div>
              <p className="mt-1.5 text-muted-foreground" data-testid="brighten-filter-about">
                {FILTERS[filter].about}
              </p>
            </fieldset>

            <fieldset className="space-y-1.5">
              <legend className="mb-1.5 font-bold">Trang</legend>
              <label className="flex items-center gap-2">
                <input type="radio" className="accent-primary" name="brighten-pages" checked={choice === 'all'} onChange={() => setChoice('all')} data-testid="brighten-pages-all" />
                Mọi trang quét ({scans.length} trang)
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" className="accent-primary" name="brighten-pages" checked={choice === 'current'} onChange={() => setChoice('current')} data-testid="brighten-pages-current" />
                Trang đang xem (trang {current}){isScan(current - 1) ? '' : ', không phải trang quét'}
              </label>
              <label className="flex flex-wrap items-center gap-2">
                <input type="radio" className="accent-primary" name="brighten-pages" checked={choice === 'list'} onChange={() => setChoice('list')} data-testid="brighten-pages-list" />
                Các trang
                <input
                  value={list}
                  placeholder="ví dụ 1-3, 5"
                  onChange={(e) => setList(e.target.value)}
                  onFocus={() => setChoice('list')}
                  data-testid="brighten-pages-text"
                  aria-label="Các trang cần làm sáng"
                  className="h-8 min-w-0 flex-1 rounded-md border bg-white px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </label>
              {parsed && !parsed.ok && list.trim() && (
                <p className="text-destructive" data-testid="brighten-pages-error">
                  {parsed.error}
                </p>
              )}
            </fieldset>

            <p className="text-muted-foreground" data-testid="brighten-plan" data-count={todo.length}>
              {todo.length ? `Sẽ làm sáng ${todo.length} trang.` : 'Không có trang quét nào trong lựa chọn này.'}
              {todo.length > 0 && left.length > 0 && ` Trang ${pageList(left)} không phải trang quét, giữ nguyên.`}
            </p>

            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={onClose} data-testid="brighten-cancel">
                Hủy
              </Button>
              <Button size="sm" disabled={!todo.length} onClick={() => void go()} data-testid="brighten-go">
                <SunMedium /> Làm sáng {todo.length} trang
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
