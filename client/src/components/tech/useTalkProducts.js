// client/src/components/tech/useTalkProducts.js
//
// The talk-first pest Complete sheet (owner 2026-12-26). `useTalkSheet` opens the sheet on the usual mix, sized for
// the home, and keeps the house mix ready for the words; `useNoteProductRead` reads the note as soon as the technician stops talking or leaves the box.
// It runs only on the one-tap report with voice fill on (GATE_ONE_TAP_REPORT, GATE_FAST_COMPLETE_VOICE_FILL): with either
// off the sheet opens on the house mix and the note is not read for products.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sheetRowsOf } from './FastCompleteBothVisits';
import { NO_TALK, pickedRows, sizedHouseMix, withTalkRules } from '../../lib/talk-products';
import { isEditableOneTapUndoDraft } from './fastCompleteOneTap';
import { useDraftState } from '../../hooks/useSheetDraft';

/** The sheet's context and the talk rules: `{ ctx, talk }`, `talk` is NO_TALK on every other visit. */
export function useTalkSheet({ ctx, service, enabled, makeRow }) {
  const on = enabled && ctx.houseMix === true && ctx.rows.length > 0 && !isEditableOneTapUndoDraft(service?.restoredFromUndo);
  return useMemo(() => {
    if (!on) return { ctx, talk: NO_TALK };
    const usualIds = new Set(ctx.rows.filter((row) => row.active).map((row) => String(row.productId)));
    // The indoor sprays stand on the sheet off (owner 2026-12-29); one said or picked goes on at its own rate.
    const waiting = ctx.rows.filter((row) => row.waiting);
    const inside = waiting.map((row) => ({ ...row, active: true, waiting: false }));
    const mix = () => sizedHouseMix(ctx, makeRow);
    // On the sheet without a tap, so a corrected note can take it back off. One picked from the search is the technician's.
    const fromMix = () => mix().map((row) => ({ ...row, fromMix: true }));
    return {
      ctx: { ...ctx, rows: [...fromMix().filter((row) => usualIds.has(String(row.productId))), ...waiting] },
      talk: {
        on: true,
        rowFor: (product) => [...fromMix(), ...inside].find((row) => String(row.productId) === String(product.id)) || null,
        pick: (product) => pickedRows([...mix(), ...inside], product),
        rules: (fill, note, rows) => withTalkRules(fill, { note, usualIds, mix: mix(), rows, catalog: ctx.products }),
        planCtx: (sheetCtx) => ({ ...sheetCtx, rows: [...mix(), ...waiting] }),
      },
    };
  }, [on, ctx, makeRow]);
}

// Runs `read` once for the same words, when a dictation ends or the technician leaves the box.
function useReadWhenSaid({ enabled, note, dictationPending, read, readNote }) {
  const latest = useRef(null);
  latest.current = { enabled, note, dictationPending, read };
  const tried = useRef(readNote || ''); // a restored note was read before
  const run = useCallback(() => {
    const now = latest.current;
    const said = String(now.note || '').trim();
    if (!now.enabled || now.dictationPending || !said || said === tried.current) return;
    tried.current = said;
    void now.read();
  }, []);
  const wasDictating = useRef(dictationPending);
  useEffect(() => {
    const ended = wasDictating.current && !dictationPending;
    wasDictating.current = dictationPending;
    if (ended) run();
  }, [dictationPending, run]);
  return useCallback((event) => { if (event.target?.tagName === 'TEXTAREA') run(); }, [run]);
}

/**
 * Reading the note for products ahead of the report: which words were read last, and whether a read is running. Any sheet
 * reads before it writes; talk-first also reads as the words are said (`onNoteBlur`, undefined on every other visit).
 */
export function useNoteProductRead({ talk, ctx, products, productVoice, note, writing, oneBreath, dictationPending, method, hasAmount }) {
  const [preReading, setPreReading] = useState(false);
  const [readNote, setReadNote] = useDraftState('readNote', null);
  // Reads now, and answers the rows as they then stand.
  const readProducts = async () => {
    setPreReading(true);
    let filled;
    try {
      filled = sheetRowsOf(ctx, productVoice.settle(await productVoice.read(note), method, note));
    } finally {
      setPreReading(false);
    }
    setReadNote(note.trim());
    // A product said with no amount opens on its amounts: one tap answers it.
    const amountless = talk.on && filled.find((row) => row.active && !hasAmount(row));
    if (amountless) products.setEditingId(amountless.productId);
    return filled;
  };
  const enabled = talk.on && !!productVoice.read && !oneBreath.enabled && !preReading && !writing;
  const onBlur = useReadWhenSaid({ enabled, note, dictationPending, read: readProducts, readNote });
  // Talk-first shows a failed read as one line, with a Retry while there is a reader to ask.
  const noteVoice = talk.on ? { ...productVoice, failedLine: true, retry: productVoice.read ? readProducts : null, retrying: preReading } : productVoice;
  return { preReading, readNote, setReadNote, readProducts, noteVoice, onNoteBlur: talk.on ? onBlur : undefined };
}
