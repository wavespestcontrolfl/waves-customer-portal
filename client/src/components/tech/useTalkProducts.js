// client/src/components/tech/useTalkProducts.js
//
// The talk-first pest Complete sheet (owner 2026-12-26). `useTalkSheet` opens the sheet with no products and keeps the
// house mix ready for the words; `useTalkRead` reads the note as soon as the technician stops talking or leaves the box.
// It runs only on the one-tap report with voice fill on (GATE_ONE_TAP_REPORT, GATE_FAST_COMPLETE_VOICE_FILL): with either
// off the sheet opens on the house mix, as before.
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { pickedRows, sizedHouseMix, withTalkRules } from '../../lib/talk-products';
import { isEditableOneTapUndoDraft } from './fastCompleteOneTap';

/** The sheet's context and the talk rules: `{ ctx, talk }`, `talk` null on every other visit. */
export function useTalkSheet({ ctx, service, enabled, makeRow }) {
  const on = enabled && ctx.houseMix === true && ctx.rows.length > 0 && !isEditableOneTapUndoDraft(service?.restoredFromUndo);
  return useMemo(() => {
    if (!on) return { ctx, talk: null };
    const usualIds = new Set(ctx.rows.map((row) => String(row.productId)));
    const mix = () => sizedHouseMix(ctx, makeRow);
    return {
      ctx: { ...ctx, rows: [], talkFirst: true },
      talk: {
        mix,
        usual: () => mix().filter((row) => usualIds.has(String(row.productId))),
        rowFor: (product) => mix().find((row) => String(row.productId) === String(product.id)) || null,
        pick: (product) => pickedRows(mix(), product),
        rules: (fill, note, rows) => withTalkRules(fill, { note, usualIds, mix: mix(), rows }),
      },
    };
  }, [on, ctx, makeRow]);
}

export function useTalkRead({ enabled, note, dictationPending, read }) {
  const latest = useRef(null);
  latest.current = { enabled, note, dictationPending, read };
  const tried = useRef('');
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
