// admin-ui-standard: v1
// client/src/components/tech/FastCompleteVoiceFill.jsx
//
// Fast Complete voice fill (GATE_FAST_COMPLETE_VOICE_FILL), the sheet half: the
// "Tell me what you did" mic, the Confirm and Check lists, the muted "Heard: ..."
// lines and the office note. The mic's recording goes to hooks/useVoiceFill.js
// (our own transcriber, never the browser's speech recognition); the answer
// becomes taps through lib/fast-complete-voice-plan.js and the sheet's own state
// setters. Nothing is completed from here, and no transcript ever reaches the
// browser.
import { NO_TALK } from '../../lib/talk-products';
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import useSpeechDictation from '../../hooks/useSpeechDictation';
import { captureTelemetryOption } from '../../hooks/serverDictation';
import useVoiceFill from '../../hooks/useVoiceFill';
import { answeredByList, lawnRowWatch, planLawnVoiceFill, planVoiceFill, unresolvedChecks } from '../../lib/fast-complete-voice-plan';
import { Button, Textarea } from '../ui';
import { MicGlyph } from './DictationButton';
import DictationTalkBar, { talkBarPhase } from './DictationTalkBar';
import NoteDictationAssist, { joinNoteText } from './NoteDictationAssist';
import { dropMoneyChange, mergeMoneyWarnings, mergeSuggestions, replaceSuggestionWord } from '../admin/SmsDictationAssist';
import '../../styles/tech-workflow.css';

const VOICE_SHEET = 'pest_reservice';
// The server keeps this much of an office note (complete-scheduled-service.js
// OFFICE_NOTE_MAX_CHARS); the box never holds more.
export const OFFICE_NOTE_MAX_CHARS = 800;

// The sheet's voice-fill state: Checks, Heard lines, the office note, and
// `apply`, which turns one fill into taps. `sheet` carries the sheet's own
// pieces: { ops, ctx, products, form, setForm, chooseMethod, appendNote }.
export function useVoiceFillSheet({ enabled, request, serviceId, sheet }) {
  const { fillFromClip, status, error, unavailable } = useVoiceFill({ request, serviceId, sheet: VOICE_SHEET });
  const [checks, setChecks] = useState([]);
  // What the fill set, until the tech taps ✓ or changes it (one tap per product,
  // visit taps too: owner 2026-10-02).
  const [confirms, setConfirms] = useState([]);
  const [heard, setHeard] = useState({ products: {}, visit: '' });
  const [officeNote, setOfficeNote] = useState('');
  const nextId = useRef(0);
  // The fill lands later than it was asked for: plan it against the sheet as
  // it is when it arrives, so a tap made meanwhile is kept.
  const latest = useRef(sheet);
  latest.current = sheet;

  const apply = useCallback((result) => {
    const { ops, ctx, products, form, setForm, chooseMethod, appendNote } = latest.current;
    const plan = planVoiceFill({ fill: result, rows: products.rows, form, ctx, ops });
    products.applyFill(plan.added, plan.patches);
    const { method, ...visitPatch } = plan.formPatch;
    if (Object.keys(visitPatch).length) setForm((prev) => ({ ...prev, ...visitPatch }));
    if (method) chooseMethod(method);
    if (plan.customerNote) appendNote(plan.customerNote);
    if (plan.officeNote) setOfficeNote((prev) => (prev.trim() ? `${prev.trimEnd()}\n${plan.officeNote}` : plan.officeNote));
    // a newer fill of the same field replaces the older confirm
    setConfirms((prev) => [
      ...prev.filter((old) => !plan.confirms.some((next) => next.watch === old.watch)),
      ...plan.confirms.map((confirm) => ({ ...confirm, id: ++nextId.current })),
    ]);
    setHeard((prev) => ({ products: { ...prev.products, ...plan.heard.products }, visit: plan.heard.visit || prev.visit }));
    setChecks((prev) => [...prev, ...plan.checks.map((check) => ({ ...check, id: ++nextId.current }))]);
  }, []);

  // The recording, once: a fill that answers is applied, nothing else is.
  const onClip = useCallback(async (blob, durationSeconds, captureMeta) => {
    const result = await fillFromClip(blob, durationSeconds, captureMeta);
    if (result) apply(result);
  }, [fillFromClip, apply]);

  // Fixing the field a Check points at clears it.
  const { rows } = sheet.products;
  const { form } = sheet;
  // Changing what a confirm points at is the tech's own tap: it is confirmed.
  useEffect(() => {
    setChecks((prev) => (prev.length ? unresolvedChecks(prev, rows, form) : prev));
    setConfirms((prev) => (prev.length ? unresolvedChecks(prev, rows, form) : prev));
  }, [rows, form]);

  const dismiss = useCallback((id) => setChecks((prev) => prev.filter((check) => check.id !== id)), []);
  // ✓ on a product row makes the row the tech's own: its way (even the standard
  // one) is then a pick a later fill raises a Check against, never replaces.
  // An added product's way is stored as picked (like the picker's own pick with
  // voice fill on); a house-mix row has no picker and keeps following How.
  const confirmsRef = useRef(confirms);
  confirmsRef.current = confirms;
  const confirm = useCallback((id) => {
    const item = confirmsRef.current.find((entry) => entry.id === id);
    const [kind, key] = String(item?.watch || '').split(':');
    if (kind === 'row') {
      const { ops, products } = latest.current;
      const row = products.rows.find((r) => String(r.productId) === key);
      // the confirmed amount is the tech's too
      // ...and so is its own way, when it has one (a bait, a granule). A spray row
      // that follows How keeps following it: How has its own confirm.
      const ownWay = row?.added && !ops.followsVisitMethod(row);
      if (row) products.updateRow(row.productId, ownWay ? { amountPicked: true, methodPicked: true } : { amountPicked: true });
    }
    setConfirms((prev) => prev.filter((entry) => entry.id !== id));
  }, []);

  // A 404 later (gate turned off) takes the mic away, never what is already on
  // the sheet: open Checks, confirms and the office note stay reachable while
  // they hold Complete.
  const pending = checks.length > 0 || confirms.length > 0 || officeNote.trim() !== '';
  return {
    enabled: enabled && (!unavailable || pending),
    micEnabled: enabled && !unavailable,
    filling: status === 'filling',
    error,
    checks,
    confirms,
    confirm,
    officeNoteTooLong: officeNote.length > OFFICE_NOTE_MAX_CHARS,
    heard,
    officeNote,
    setOfficeNote,
    dismiss,
    onClip,
  };
}

// ── The report flow (any pest visit) ──────────────────────────────────────
// That sheet's note is the tech's own words, so its mic answers words for the
// note box and the products are read from the note when the report is written.

const clipExtension = (type) => (type.includes('mp4') ? 'mp4' : type.includes('ogg') ? 'ogg' : type.includes('wav') ? 'wav' : type.includes('mpeg') ? 'mp3' : 'webm');
export const NOTE_CLIP_ERROR = "Couldn't hear that. Try again, or type it.";

function buildNoteClipForm(blob, durationSeconds) {
  const form = new FormData();
  const type = (blob.type || 'audio/webm').split(';')[0];
  if (Number.isFinite(durationSeconds) && durationSeconds > 0) form.append('duration_seconds', String(Math.round(durationSeconds)));
  form.append('audio', blob, `note.${clipExtension(type)}`);
  return form;
}

function buildNoteUndo(prevNote, setNote, text, rawText) {
  if (typeof prevNote !== 'string' || typeof setNote !== 'function') return null;
  return {
    prevNote,
    afterNote: joinNoteText(prevNote, text),
    rawNote: typeof rawText === 'string' && rawText !== text ? joinNoteText(prevNote, rawText) : null,
  };
}

function applyTrackedNoteReplace(refs, nextText, kind = 'machine') {
  if (typeof refs.current.setNote !== 'function') return;
  const before = String(refs.current.note || '');
  if (nextText === before) return;
  refs.current.outcome?.onMachineWrite(before, nextText, kind);
  refs.current.setNote(nextText);
}

// The note's mic on our own transcriber (owner ruling 2026-10-03), heard with the
// sheet's product names: `onClip` for VisitNote (undefined with voice fill off), plus
// in-memory manual resend on dropped clips, guarded Undo/Raw, money warnings, and chips.
export function useNoteClip({ enabled, request, serviceId, onText, note, setNote, onPendingChange, outcome }) {
  const [state, setState] = useState({ error: '', unavailable: false, retrying: false });
  const [pendingClip, setPendingClip] = useState(null);
  const [assist, setAssist] = useState({ undo: null, money: null, suggestions: [] });
  const refs = useRef({ note, setNote, onPendingChange, outcome, mounted: true, manualRetry: false });
  Object.assign(refs.current, { note, setNote, onPendingChange, outcome });
  if (typeof note === 'string') outcome?.setLatestText?.(note);
  const finishRetry = useCallback(() => {
    if (!refs.current.manualRetry) return;
    refs.current.manualRetry = false;
    refs.current.onPendingChange?.(false);
  }, []);
  useEffect(() => { refs.current.mounted = true; return () => { refs.current.mounted = false; finishRetry(); }; }, [finishRetry]);
  useEffect(() => { setPendingClip(null); setAssist({ undo: null, money: null, suggestions: [] }); setState({ error: '', unavailable: false, retrying: false }); }, [serviceId]);
  useEffect(() => {
    if (typeof note !== 'string') return;
    if (!note.trim()) setAssist({ undo: null, money: null, suggestions: [] });
    else if (assist.undo && note !== assist.undo.afterNote) setAssist((p) => ({ ...p, undo: null }));
  }, [note, assist.undo]);

  const onDictated = useCallback((text, meta) => {
    const said = String(text || '').trim();
    if (!said) return;
    const prevNote = typeof refs.current.note === 'string' ? refs.current.note : '';
    refs.current.outcome?.onDictationInsert(prevNote, joinNoteText(prevNote, said), said.length, meta?.pilotClipId);
    onText(said);
  }, [onText]);

  const applyResponse = useCallback((data) => {
    const text = String(data?.text || '').trim();
    if (!text) return setState((p) => ({ ...p, error: "Didn't catch anything. Tap the mic and try again.", retrying: false }));
    const nextUndo = buildNoteUndo(refs.current.note, refs.current.setNote, text, data?.rawText);
    onDictated(text, data);
    setAssist((p) => ({
      undo: nextUndo || p.undo,
      money: data?.money ? mergeMoneyWarnings(p.money, data.money) : p.money,
      suggestions: data?.suggestions?.length ? mergeSuggestions(p.suggestions, data.suggestions) : p.suggestions,
    }));
    return setState((p) => ({ ...p, error: '', retrying: false }));
  }, [onDictated]);

  const onClip = useCallback(async (blob, durationSeconds, captureMeta) => {
    if (!blob || !blob.size) return;
    setState((p) => ({ ...p, error: '', retrying: true }));
    try {
      const form = buildNoteClipForm(blob, durationSeconds);
      const data = await request(`/admin/dispatch/${encodeURIComponent(serviceId)}/fast-complete/voice-fill/dictation`, { method: 'POST', body: form, ...captureTelemetryOption(captureMeta) });
      if (!refs.current.mounted) return;
      setPendingClip(null);
      applyResponse(data);
    } catch (err) {
      if (!refs.current.mounted) return;
      if (err?.status === 404) { setPendingClip(null); setState({ error: '', unavailable: true, retrying: false }); return; }
      const retryable = !err?.status || err.status >= 500 || err.status === 408 || err.status === 429;
      setPendingClip(retryable ? { blob, durationSeconds, captureMeta } : null);
      setState({ error: NOTE_CLIP_ERROR, unavailable: false, retrying: false });
    }
  }, [request, serviceId, applyResponse]);

  const restore = (nextText, kind) => {
    if (nextText != null && refs.current.note === assist.undo?.afterNote) applyTrackedNoteReplace(refs, nextText, kind);
    setAssist((p) => ({ ...p, undo: null }));
  };
  return {
    onClip: enabled && !state.unavailable ? onClip : undefined,
    onDictated,
    error: state.error, retrying: state.retrying, hasPendingRetry: Boolean(pendingClip),
    retryPending: () => {
      if (!pendingClip || state.retrying) return;
      refs.current.outcome?.onRetry();
      refs.current.manualRetry = true;
      refs.current.onPendingChange?.(true);
      void onClip(pendingClip.blob, pendingClip.durationSeconds, pendingClip.captureMeta).finally(finishRetry);
    },
    discardPending: () => { setPendingClip(null); setState((p) => ({ ...p, error: '', retrying: false })); },
    undo: assist.undo, useRaw: () => restore(assist.undo?.rawNote, 'raw'), undoLast: () => restore(assist.undo?.prevNote, 'undo'),
    money: assist.money, dismissMoney: () => setAssist((p) => ({ ...p, money: null })),
    applyMoneyChange: (item) => { applyTrackedNoteReplace(refs, String(refs.current.note || '').replace(item.from, item.to)); setAssist((p) => ({ ...p, money: dropMoneyChange(p.money, item) })); },
    suggestions: assist.suggestions,
    applySuggestion: (item, opt) => { applyTrackedNoteReplace(refs, replaceSuggestionWord(String(refs.current.note || ''), item.found, opt)); setAssist((p) => ({ ...p, suggestions: p.suggestions.filter((s) => s.found !== item.found) })); },
    dismissSuggestion: (found) => setAssist((p) => ({ ...p, suggestions: p.suggestions.filter((s) => s.found !== found) })),
  };
}

export { NoteDictationAssist };

// What the tech declined: a product the fill put on the sheet that the tech then
// took off, with the note it was read from. Reading the same note again does not
// bring it back (whatever words the reader quotes this time); an edited note does.
const noteKey = (note) => String(note || '').trim();
const notDeclined = (declined, note) => (product) => declined.get(String(product.productId)) !== noteKey(note);

// A spray's way is the note's own read on this sheet (visit-voice-facts), so a
// product's spray way is not a tap here; any other way (a bait, a granule) is.
const withoutSprayWay = (product, ops) => (ops.sprayMethods.has(product.method) ? { ...product, method: '' } : product);
const withFill = (rows, added, patches) => {
  const known = new Set(rows.map((row) => String(row.productId)));
  return [
    ...rows.map((row) => (patches[row.productId] ? { ...row, ...patches[row.productId] } : row)),
    ...added.filter((row) => !known.has(String(row.productId))),
  ];
};

// A read that failed fills nothing, so the tech is told: a product they said aloud
// is not on the record unless they add it.
export const PRODUCT_READ_FAILED = "I couldn't read the products from your note. Add any product you applied (Products, Edit).";

// The products the note names, read when the report is written and applied as
// unconfirmed rows: `read(note)` asks, `settle(fill, sprayMethod)` turns the answer
// into taps and answers the rows as they then stand (the report is written from
// those; `note` is the note that was read). Confirms and Checks hold Send and finish until the tech answers each.
// `products` is the sheet's useProductRows; `ops` its row rules.
// `sprayFromNote` (a plain pest visit): a spray's way is the note's own read, so a
// product's spoken spray way is not a tap. A specialty visit has no such read: its
// rows take the way said for each.
// `talk` (the talk-first pest sheet, useTalkProducts.js): the words also bring the usual mix and Crosscheck's surfactant,
// and the list itself is what the technician checks, so no row waits on a ✓ (owner 2026-12-26).
export function useProductVoiceFill({ enabled, request, serviceId, products, ctx, ops, sprayFromNote = true, talk = NO_TALK }) {
  const [checks, setChecks] = useState([]);
  const [confirms, setConfirms] = useState([]);
  const [heard, setHeard] = useState({ products: {}, visit: '' });
  const [unavailable, setUnavailable] = useState(false);
  const nextId = useRef(0);
  // A Check the tech already answered is not raised again by the next read of the
  // same note.
  const answered = useRef(new Set());
  // A product the fill added that the tech then removed or turned off stays that
  // way: the next read of the same note does not bring it back.
  const addedByFill = useRef(new Map());
  const declined = useRef(new Map());
  const latest = useRef({ products, ctx, ops, sprayFromNote, talk });
  latest.current = { products, ctx, ops, sprayFromNote, talk };
  const rowsRef = useRef(products.rows);
  rowsRef.current = products.rows;
  const on = enabled && !unavailable;

  const read = useCallback(async (note) => {
    try {
      return await request(`/admin/dispatch/${encodeURIComponent(serviceId)}/fast-complete/voice-fill/products`, { method: 'POST', body: JSON.stringify({ note }) });
    } catch (err) {
      // Gate turned off since the sheet opened: voice fill is simply gone.
      if (err?.status === 404) {
        setUnavailable(true);
        return { status: 'unavailable' };
      }
      // A failed read: `settle` raises a Check for it.
      return null;
    }
  }, [request, serviceId]);

  const settle = useCallback((fill, sprayMethod, note) => {
    const rows = rowsRef.current;
    if (fill?.status === 'unavailable') return rows;
    if (!fill || fill.status !== 'read') {
      // Nothing was filled, and the tech has not been told so yet for this sheet.
      setChecks((prev) => (prev.some((check) => check.text === PRODUCT_READ_FAILED) || answered.current.has(PRODUCT_READ_FAILED)
        ? prev
        : [...prev, { text: PRODUCT_READ_FAILED, id: ++nextId.current }]));
      return rows;
    }
    // A read that worked: an earlier failure is answered, and a later one is told again.
    answered.current.delete(PRODUCT_READ_FAILED);
    setChecks((prev) => (prev.some((check) => check.text === PRODUCT_READ_FAILED) ? prev.filter((check) => check.text !== PRODUCT_READ_FAILED) : prev));
    const { products: sheetProducts, ctx: sheetCtx, ops: sheetOps, sprayFromNote: stripSprays, talk: talkRules } = latest.current;
    const said = talkRules.rules(fill, note, rows);
    const spoken = (said.products || []).filter(notDeclined(declined.current, note)).map((product) => (stripSprays ? withoutSprayWay(product, sheetOps) : product));
    const plan = planVoiceFill({
      fill: { products: spoken, unclear: said.unclear },
      rows: said.kept,
      form: { method: sprayMethod },
      ctx: talkRules.planCtx(sheetCtx),
      ops: sheetOps,
    });
    sheetProducts.applyFill(plan.added, plan.patches, said.dropped);
    for (const key of said.dropped) addedByFill.current.delete(key);
    const filled = withFill(said.kept, plan.added, plan.patches);
    rowsRef.current = filled;
    for (const row of filled.filter((item) => (talkRules.on || item.added) && (plan.added.includes(item) || plan.patches[item.productId]?.active))) addedByFill.current.set(String(row.productId), noteKey(note));
    if (!talkRules.on) setConfirms((prev) => [
      ...prev.filter((old) => !plan.confirms.some((next) => next.watch === old.watch)),
      ...plan.confirms.map((confirm) => ({ ...confirm, id: ++nextId.current })),
    ]);
    setHeard((prev) => ({ ...prev, products: { ...prev.products, ...plan.heard.products } }));
    setChecks((prev) => {
      const open = new Set(prev.map((check) => check.text));
      const fresh = plan.checks.filter((check) => !open.has(check.text) && !answered.current.has(check.text));
      return fresh.length ? [...prev, ...fresh.map((check) => ({ ...check, id: ++nextId.current }))] : prev;
    });
    return filled;
  }, []);

  // Fixing the row a Check or a confirm points at answers it.
  const { rows } = products;
  useEffect(() => {
    const form = { method: '' };
    const onSheet = new Set(rows.filter((row) => row.active !== false).map((row) => String(row.productId)));
    for (const [id, readFrom] of addedByFill.current) {
      if (onSheet.has(id)) continue;
      addedByFill.current.delete(id);
      declined.current.set(id, readFrom);
    }
    setChecks((prev) => (prev.length ? unresolvedChecks(prev, rows, form) : prev));
    setConfirms((prev) => (prev.length ? unresolvedChecks(prev, rows, form) : prev));
  }, [rows]);

  const dismiss = useCallback((id) => setChecks((prev) => {
    const check = prev.find((entry) => entry.id === id);
    if (check) answered.current.add(check.text);
    return prev.filter((entry) => entry.id !== id);
  }), []);
  const confirmsRef = useRef(confirms);
  confirmsRef.current = confirms;
  // ✓ makes the row the tech's own: a later read raises a Check against it, never
  // replaces it.
  const confirm = useCallback((id) => {
    const item = confirmsRef.current.find((entry) => entry.id === id);
    const key = String(item?.watch || '').split(':')[1];
    const { products: sheetProducts, ops: sheetOps } = latest.current;
    const row = rowsRef.current.find((r) => String(r.productId) === key);
    const ownWay = row?.added && !sheetOps.followsVisitMethod(row);
    if (row) sheetProducts.updateRow(row.productId, ownWay ? { amountPicked: true, methodPicked: true } : { amountPicked: true });
    setConfirms((prev) => prev.filter((entry) => entry.id !== id));
  }, []);

  const pending = checks.length > 0 || confirms.length > 0;
  return {
    // what is already on the sheet stays reachable if the gate turns off later
    enabled: enabled && (!unavailable || pending),
    read: on ? read : null,
    settle,
    checks,
    confirms,
    confirm,
    dismiss,
    heard,
  };
}

// ── The lawn re-service sheet ─────────────────────────────────────────────
// One screen, no report step: the tech taps "Fill products from my note" and the
// read lands on the sheet's own rows (a tile turned on, a product added, an amount,
// a way), each waiting on a ✓. `products` is that sheet's useProductRows (with
// `applyVoiceFill` and `makeRow`); `ctx` its loaded context.
export const LAWN_FILL_ERROR = "Couldn't read the products from your note. Pick them by hand.";
export function useLawnVoiceFill({ enabled, request, serviceId, products, ctx }) {
  const [checks, setChecks] = useState([]);
  const [confirms, setConfirms] = useState([]);
  const [heard, setHeard] = useState({ products: {}, visit: '' });
  const [status, setStatus] = useState({ filling: false, error: '', unavailable: false });
  const nextId = useRef(0);
  const answered = useRef(new Set());
  // A product the fill turned on or added that the tech then turned off or removed
  // stays that way on the next read of the same note.
  const setByFill = useRef(new Map());
  const declined = useRef(new Map());
  const latest = useRef({ products, ctx });
  latest.current = { products, ctx };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const read = useCallback(async (note) => {
    setStatus((prev) => ({ ...prev, filling: true, error: '' }));
    let answer = null;
    let gone = false;
    try {
      answer = await request(`/admin/dispatch/${encodeURIComponent(serviceId)}/fast-complete/voice-fill/products`, { method: 'POST', body: JSON.stringify({ note }) });
    } catch (err) { gone = err?.status === 404; }
    if (!mounted.current) return null;
    if (answer?.status !== 'read') {
      setStatus({ filling: false, error: gone ? '' : LAWN_FILL_ERROR, unavailable: gone });
      return gone ? { status: 'unavailable' } : (answer && typeof answer === 'object' ? answer : null);
    }
    setStatus({ filling: false, error: '', unavailable: false });
    return answer;
  }, [request, serviceId]);

  const settle = useCallback((answer, _method, note) => {
    if (answer?.status !== 'read') return;
    const { products: sheetProducts, ctx: sheetCtx } = latest.current;
    const rows = sheetProducts.rows;
    const plan = planLawnVoiceFill({
      fill: { ...answer, products: (answer.products || []).filter(notDeclined(declined.current, note)) },
      rows, catalog: sheetCtx.products || sheetCtx.catalog || [], methods: (sheetCtx.methods || []).map((c) => c.value), makeRow: sheetProducts.makeRow,
    });
    sheetProducts.applyVoiceFill(plan.added, plan.patches);
    const filled = new Map([...rows.map((r) => [String(r.productId), plan.patches[String(r.productId)] ? { ...r, ...plan.patches[String(r.productId)] } : r]), ...plan.added.map((r) => [String(r.productId), r])]);
    const held = (item) => (item.watch ? { ...item, baseline: lawnRowWatch(filled.get(item.watch)) } : item);
    for (const item of plan.confirms) setByFill.current.set(item.watch, noteKey(note));
    setConfirms((prev) => [...prev.filter((o) => !plan.confirms.some((n) => n.watch === o.watch)), ...plan.confirms.map((i) => ({ ...held(i), id: ++nextId.current }))]);
    setHeard((prev) => ({ ...prev, products: { ...prev.products, ...plan.heard } }));
    setChecks((prev) => {
      const open = new Set(prev.map((c) => c.text));
      const fresh = plan.checks.filter((c) => !open.has(c.text) && !answered.current.has(c.text));
      return fresh.length ? [...prev, ...fresh.map((c) => ({ ...held(c), id: ++nextId.current }))] : prev;
    });
  }, []);

  const fill = useCallback(async (note) => { const answer = await read(note); if (answer?.status === 'read') settle(answer, '', note); }, [read, settle]);

  // Changing the row a confirm or a Check points at answers it.
  const { rows } = products;
  useEffect(() => {
    const byKey = new Map(rows.map((row) => [String(row.productId), row]));
    for (const [id, readFrom] of setByFill.current) {
      const row = byKey.get(id);
      if (row && row.active !== false) continue;
      setByFill.current.delete(id);
      declined.current.set(id, readFrom);
    }
    const stillOpen = (list) => {
      const open = list.filter((item) => !answeredByList(item, rows)).filter((item) => !item.watch || lawnRowWatch(byKey.get(item.watch)) === item.baseline);
      return open.length === list.length ? list : open;
    };
    setChecks(stillOpen);
    setConfirms(stillOpen);
  }, [rows]);

  const dismiss = useCallback((id) => setChecks((prev) => {
    const check = prev.find((entry) => entry.id === id);
    if (check) answered.current.add(check.text);
    return prev.filter((entry) => entry.id !== id);
  }), []);
  const confirmsRef = useRef(confirms);
  confirmsRef.current = confirms;
  // ✓ makes the row's amount the tech's own (no longer "last time's"): a later
  // read that hears another amount raises a Check, never replaces it.
  const confirm = useCallback((id) => {
    const item = confirmsRef.current.find((entry) => entry.id === id);
    const row = latest.current.products.rows.find((r) => String(r.productId) === item?.watch);
    if (row) latest.current.products.updateRow(row.productId, { fromLast: false });
    setConfirms((prev) => prev.filter((entry) => entry.id !== id));
  }, []);

  const pending = checks.length > 0 || confirms.length > 0;
  return {
    enabled: enabled && (!status.unavailable || pending),
    fillEnabled: enabled && !status.unavailable,
    filling: status.filling,
    error: status.error,
    fill,
    read,
    settle,
    checks,
    confirms,
    confirm,
    dismiss,
    heard,
  };
}

// The lawn sheet's one tap: read the products out of the note.
export function NoteProductsFill({ voice, note, locked, busy }) {
  if (!voice.fillEnabled) return null;
  return (
    <section className="tech-visit-choice-section">
      <Button aria-label="Fill products from my note"
        type="button"
        variant="primary"
        className="tech-visit-action tech-visit-wide"
        loading={voice.filling}
        disabled={locked || busy || voice.filling || !note.trim()}
        onClick={() => voice.fill(note)}
      >
        Fill
      </Button>
      {voice.error && <p className="tech-visit-muted tech-visit-status--warn" role="status">{voice.error}</p>}
    </section>
  );
}

// The mic always records and sends the clip to our own transcriber (owner ruling
// 2026-10-03): never the browser's speech recognition. Nothing is kept here.
function VoiceFillMic({ locked, filling, error, onClip, onPendingChange }) {
  const finishRef = useRef(null);
  const { listening, recording, supported, toggle, cancel, abandon, starting, uploading, audioLevel, elapsedSeconds } = useSpeechDictation(null, { clipHandler: onClip, micRef: finishRef });
  // A clip still being recorded or sent would miss the save.
  const pending = starting || listening || uploading;
  useEffect(() => {
    onPendingChange?.(pending);
    return () => onPendingChange?.(false);
  }, [pending, onPendingChange]);

  const isStarting = Boolean(starting && !recording);
  const canCancel = Boolean((recording || listening) && typeof abandon === 'function');
  useEffect(() => {
    if (!canCancel && !isStarting) return undefined;
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (isStarting) cancel();
      else abandon();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [canCancel, isStarting, cancel, abandon]);

  const phase = talkBarPhase({ starting: isStarting, recording: listening, uploading, busy: filling });
  return (
    <section className="tech-visit-choice-section">
      {supported && phase ? (
        <DictationTalkBar
          phase={phase}
          size="default"
          elapsedSeconds={elapsedSeconds}
          audioLevel={audioLevel}
          onCancel={isStarting ? cancel : abandon}
          onFinish={toggle}
          finishRef={finishRef}
        />
      ) : supported ? (
        <Button aria-label="Talk: tell me what you did"
          type="button"
          variant="primary"
          className="tech-visit-action tech-visit-wide tech-voice-mic"
          onClick={toggle}
          disabled={locked}
          aria-pressed={false}
        >
          <MicGlyph size={24} />
          Talk
        </Button>
      ) : null}
      {error && <p className="tech-visit-muted tech-visit-status--warn" role="status">{error}</p>}
    </section>
  );
}

// What the fill could not settle. Each one holds Complete until the tech taps
// it away or fixes the field it points at.
// The talk-first sheet's failed read: one red line. Skip leaves the products to the technician.
function FailedRead({ retrying, locked, onRetry, onSkip }) {
  return (
    <div className="tech-failed-read" role="group" aria-label="Note not read">
      <p className="tech-visit-warning" role="alert">Couldn’t read the note</p>
      {onRetry && <Button type="button" variant="primary" className="tech-visit-action" disabled={locked || retrying} onClick={onRetry}>Retry</Button>}
      <Button type="button" variant="ghost" className="tech-visit-action" disabled={locked || retrying} onClick={onSkip}>Skip</Button>
    </div>
  );
}

function ChecksSection({ checks, locked, onDismiss }) {
  if (!checks.length) return null;
  return (
    <section className="tech-visit-choice-section" aria-label="Check">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Check</h3>
        <span className="tech-visit-muted">{checks.length === 1 ? '1 to look at' : `${checks.length} to look at`}</span>
      </div>
      <ul className="tech-visit-check-list">
        {checks.map((check) => (
          <li key={check.id} className="tech-visit-check">
            <span className="tech-visit-check-text">{check.text}</span>
            <Button type="button" variant="primary" className="tech-visit-action" disabled={locked} onClick={() => onDismiss(check.id)}>
              {'✓ Done'}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

// What the fill set, each waiting on the tech's ✓ (or a change to it).
function ConfirmSection({ confirms, locked, onConfirm }) {
  if (!confirms.length) return null;
  return (
    <section className="tech-visit-choice-section" aria-label="Confirm what I filled">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Confirm what I filled</h3>
        <span className="tech-visit-muted">{confirms.length === 1 ? '1 to confirm' : `${confirms.length} to confirm`}</span>
      </div>
      <ul className="tech-visit-check-list">
        {confirms.map((item) => (
          <li key={item.id} className="tech-visit-check">
            <span className="tech-visit-check-text">
              {item.text}
              {item.heard && <span className="tech-visit-heard">{`Heard: \u201C${item.heard}\u201D`}</span>}
            </span>
            <Button type="button" variant="primary" className="tech-visit-action" disabled={locked} aria-label={`Confirm ${item.text}`} onClick={() => onConfirm(item.id)}>
              {'✓ Right'}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

// A small muted "Heard: ..." under what the words filled.
function HeardLine({ children }) {
  if (!children) return null;
  return <p className="tech-visit-heard">Heard: {children}</p>;
}

// The three places the sheet shows voice fill; each shows nothing with it off.

// The mic sits OUTSIDE the sheet's form block: while it is live that whole block
// is disabled (any other tap or keystroke ends the browser's speech session and
// drops the words in flight), and the mic must stay tappable to stop.
export function VoiceFillMicBar({ voice, locked, onPendingChange }) {
  if (!voice.micEnabled) return null;
  return <VoiceFillMic locked={locked} filling={voice.filling} error={voice.error} onClip={voice.onClip} onPendingChange={onPendingChange} />;
}

// Inside the form block: what the fill set (to confirm) and could not settle.
export function VoiceFillReview({ voice, locked }) {
  if (!voice.enabled) return null;
  const failed = voice.failedLine && voice.checks.find((check) => check.text === PRODUCT_READ_FAILED);
  return (
    <>
      <ConfirmSection confirms={voice.confirms} locked={locked} onConfirm={voice.confirm} />
      {failed && <FailedRead retrying={voice.retrying} locked={locked} onRetry={voice.retry} onSkip={() => voice.dismiss(failed.id)} />}
      <ChecksSection checks={failed ? voice.checks.filter((check) => check !== failed) : voice.checks} locked={locked} onDismiss={voice.dismiss} />
    </>
  );
}

// One line per filled product row still on the sheet.
export function ProductHeardLines({ voice, rows }) {
  if (!voice.enabled) return null;
  return rows.filter((row) => voice.heard.products[row.productId]).map((row) => (
    <HeardLine key={row.productId}>{`\u201C${voice.heard.products[row.productId]}\u201D`}</HeardLine>
  ));
}

export function VisitHeardLine({ voice }) {
  if (!voice.enabled || !voice.heard.visit) return null;
  return <HeardLine>{`\u201C${voice.heard.visit}\u201D`}</HeardLine>;
}

// Internal: for the office, never on the customer report.
export function OfficeNote({ voice, locked }) {
  const id = useId();
  if (!voice.enabled) return null;
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title"><label htmlFor={id}>Office note (not on the report)</label></h3>
      </div>
      <Textarea
        id={id}
        className="tech-visit-control"
        rows={2}
        value={voice.officeNote}
        disabled={locked}
        maxLength={OFFICE_NOTE_MAX_CHARS}
        aria-invalid={voice.officeNoteTooLong || undefined}
        onChange={(e) => voice.setOfficeNote(e.target.value)}
        placeholder="Gate codes, access, anything the office should know"
      />
      {voice.officeNoteTooLong && (
        <p className="tech-visit-muted tech-visit-status--warn" role="status">{`Office note is over ${OFFICE_NOTE_MAX_CHARS} characters. Shorten it to complete.`}</p>
      )}
    </section>
  );
}
