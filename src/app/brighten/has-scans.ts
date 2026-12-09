import { useEffect, useState } from 'react';
import { closeCleanSession, openCleanSession } from '@/engine/export-client';
import type { DocumentSession } from '../use-document-session';

/**
 * Whether the open document has scanned pages (scan-clean.ts), worked out in
 * the export worker a moment after the document opens and again after its
 * pages change. The desktop top bar shows "Làm sáng bản quét" only then:
 * the bar is full at 1280 px, and the button means nothing for a document
 * of real text. The phone keeps it in ⋮ whatever the document.
 */
export function useHasScans(documentId: string | null, session: DocumentSession, enabled: boolean) {
  const [has, setHas] = useState(false);
  const { switching, contentEpoch, currentBytes } = session;
  useEffect(() => {
    setHas(false);
    if (!enabled || !documentId || switching) return;
    let dead = false;
    const t = setTimeout(async () => {
      try {
        const bytes = await currentBytes();
        if (dead) return;
        const r = await openCleanSession(bytes);
        void closeCleanSession(r.session);
        if (!dead) setHas(r.pages.some((p) => p.pictures > 0));
      } catch {
        /* the button stays hidden; ⋮ and the dialog still work */
      }
    }, 1200);
    return () => {
      dead = true;
      clearTimeout(t);
    };
  }, [documentId, enabled, switching, contentEpoch, currentBytes]);
  return has;
}
