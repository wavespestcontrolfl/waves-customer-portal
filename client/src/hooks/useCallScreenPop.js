import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { io } from 'socket.io-client';
import { bindStaffSocketTokenExpiry, getAdminAuthToken, subscribeAdminTokenRefresh } from '../lib/adminAuth';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const DISMISSED_KEY = 'waves_call_screen_pop_dismissed';
const SCREEN_POP_EVENT = 'dispatch:call_screen_pop';
const SCREEN_POP_END_EVENT = 'dispatch:call_screen_pop_ended';
const SCREEN_POP_CLEAR_EVENT = 'dispatch:call_screen_pop_cleared';
const CLOSE_AFTER_HANGUP_MS = 15 * 60 * 1000; // the server's POST_HANGUP_GRACE_MS

export function socketOrigin() {
  if (!API_BASE || API_BASE.startsWith('/')) return undefined;
  try { return new URL(API_BASE).origin; } catch { return undefined; }
}

// On the device, not the tab: iOS drops sessionStorage when it restarts the app, and a dismissed call came back.
function readDismissed() {
  try {
    const parsed = JSON.parse(localStorage.getItem(DISMISSED_KEY) || '[]');
    return new Set(Array.isArray(parsed) ? parsed.slice(-30) : []);
  } catch { return new Set(); }
}

function saveDismissed(set) {
  try { localStorage.setItem(DISMISSED_KEY, JSON.stringify([...set].slice(-30))); } catch { /* ignore */ }
}

async function fetchPopJson(path, signal) {
  const token = getAdminAuthToken();
  if (!token) return {};
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    signal,
  }).catch(() => ({}));
  if (res.status === 404) return { gone: true };
  return res.ok ? res.json() : {};
}

// Counts while the call is live and stops at the call's real length.
function useElapsedSec(call) {
  const [elapsedSec, setElapsedSec] = useState(0);
  const { started_at: startedAt, ended_at: endedAt, state } = call || {};
  useEffect(() => {
    const startMs = Date.parse(startedAt || '');
    if (!Number.isFinite(startMs)) { setElapsedSec(0); return undefined; }
    const tick = () => setElapsedSec(Math.max(0, Math.floor(((Date.parse(endedAt || '') || Date.now()) - startMs) / 1000)));
    tick();
    if (state === 'ended') return undefined;
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [startedAt, endedAt, state]);
  return elapsedSec;
}

// Closes the card 15 minutes after hang-up, or after someone opened it from a phone banner, whichever is later.
// It checks the clock instead of setting one long timer, which would run late after the computer sleeps.
function useCloseAfterHangup(call, openedFromLinkRef, close) {
  const { call_id: callId, ended_at: endedAt, state } = call || {};
  useEffect(() => {
    const endedMs = Date.parse(endedAt || '');
    if (state !== 'ended' || !Number.isFinite(endedMs)) return undefined;
    const check = () => {
      const link = openedFromLinkRef.current;
      const countFrom = Math.max(endedMs, link?.callId === callId ? link.at : 0);
      if (Date.now() >= countFrom + CLOSE_AFTER_HANGUP_MS) close(callId);
    };
    check();
    const id = setInterval(check, 10 * 1000);
    return () => clearInterval(id);
  }, [callId, endedAt, state, openedFromLinkRef, close]);
}

// Once a signal or a read says the caller hung up, nothing that lands later may bring the call back to life.
function useHangupMemory() {
  const endedCallsRef = useRef(new Map());
  return useCallback((call) => {
    if (call.ended_at) endedCallsRef.current.set(call.call_id, call.ended_at);
    const endedAt = endedCallsRef.current.get(call.call_id);
    return endedAt ? { ...call, state: 'ended', ended_at: endedAt } : call;
  }, []);
}

// A call that is over must not push aside the call on screen, unless that one is over too and older (a quick missed
// call whose hang-up beat its own ring signal).
function isOlderNews(call, shownId, shown) {
  if (call.state !== 'ended' || !shownId || shownId === call.call_id) return false;
  return shown?.state !== 'ended' || Date.parse(call.started_at) <= Date.parse(shown.started_at);
}

function useCallSocket({ enabled, authEpoch, onCallPop, onCallEnd, onCallCleared, onConnect }) {
  useEffect(() => {
    if (!enabled) return undefined;
    const token = getAdminAuthToken();
    if (!token) return undefined;
    const origin = socketOrigin();
    const opts = { auth: { token }, transports: ['websocket', 'polling'], reconnection: true };
    const socket = origin ? io(origin, opts) : io(opts);
    const handlers = { [SCREEN_POP_EVENT]: onCallPop, [SCREEN_POP_END_EVENT]: onCallEnd, [SCREEN_POP_CLEAR_EVENT]: onCallCleared, connect: onConnect };
    Object.entries(handlers).forEach(([event, handler]) => socket.on(event, handler));
    const unbind = bindStaffSocketTokenExpiry(socket);
    return () => {
      Object.entries(handlers).forEach(([event, handler]) => socket.off(event, handler));
      unbind();
      socket.disconnect();
    };
  }, [enabled, authEpoch, onCallPop, onCallEnd, onCallCleared, onConnect]);
}

export default function useCallScreenPop(enabled) {
  const location = useLocation();
  const navigate = useNavigate();
  const [activeCall, setActiveCall] = useState(null);
  const [detail, setDetail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [open, setOpen] = useState(false);
  const [authEpoch, setAuthEpoch] = useState(0);
  const dismissedRef = useRef(readDismissed());
  const detailSeqRef = useRef(0);
  const selectionSeqRef = useRef(0);
  const activeCallIdRef = useRef(null);
  const shownRef = useRef(null);
  const detailAbortRef = useRef(null);
  const activeAbortRef = useRef(null);
  const propertyIdRef = useRef(null);
  const openedFromLinkRef = useRef(null);
  const withHangup = useHangupMemory();

  // The only way a card changes. The ref moves at once, so two signals in one tick see each other; activeCallIdRef
  // runs ahead of it only while a tapped banner's call is still loading, and keepLoading leaves that one selected.
  const show = useCallback((call, { keepLoading = false } = {}) => {
    shownRef.current = call && withHangup(call);
    if (!keepLoading) activeCallIdRef.current = call?.call_id || null;
    setActiveCall(shownRef.current);
    setDetail((prev) => (prev?.call_id === call?.call_id ? prev : null));
  }, [withHangup]);

  const loadDetail = useCallback(async (callId, propertyId = null) => {
    if (!callId || dismissedRef.current.has(callId)) return;
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    const seq = ++detailSeqRef.current;
    propertyIdRef.current = propertyId;
    setLoadingDetail(true);
    try {
      const qs = propertyId ? `?propertyId=${encodeURIComponent(propertyId)}` : '';
      const json = await fetchPopJson(`/admin/call-screen-pop/${encodeURIComponent(callId)}${qs}`, controller.signal);
      if (controller.signal.aborted || seq !== detailSeqRef.current || dismissedRef.current.has(callId)) return;
      // The server no longer serves this call (a quarantined recording), so its card goes too. Any other failure keeps
      // the card that is up.
      if (json.gone) dismissedRef.current.add(callId);
      if (!json.call) { show(dismissedRef.current.has(shownRef.current?.call_id) ? null : shownRef.current); return; }
      const c = json.call;
      propertyIdRef.current = c.selected_property_id;
      setDetail(c);
      show({ ...shownRef.current, call_id: c.call_id, state: c.state, started_at: c.started_at, ended_at: c.ended_at, caller_name: c.caller_name, caller_type: c.caller_type, source: c.source, office_line: c.office_line });
    } catch { /* non-fatal */ } finally { if (seq === detailSeqRef.current) setLoadingDetail(false); }
  }, [show]);

  const hydrateActive = useCallback(({ openLive = true } = {}) => {
    if (!enabled) return;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    const snapSeq = selectionSeqRef.current;
    fetchPopJson('/admin/call-screen-pop/active', controller.signal).then((json) => {
      if (controller.signal.aborted || snapSeq !== selectionSeqRef.current || !json.enabled || !Array.isArray(json.calls)) return;
      const calls = json.calls.filter((c) => c?.call_id && !dismissedRef.current.has(c.call_id)).map(withHangup);
      const shownId = activeCallIdRef.current;
      const next = calls.find((c) => c.state !== 'ended') || calls[0];
      // The list drops a call 15 minutes after hang-up, so a card still open here asks about its own call.
      if (!next || isOlderNews(next, shownId, calls.find((c) => c.call_id === shownId) || shownRef.current)) { void loadDetail(shownId, propertyIdRef.current); return; }
      show(next);
      if (shownId === next.call_id) return;
      if (openLive && next.state !== 'ended') setOpen(true);
      void loadDetail(next.call_id);
    }).catch(() => {});
  }, [enabled, loadDetail, show, withHangup]);

  useEffect(() => () => { detailAbortRef.current?.abort(); activeAbortRef.current?.abort(); }, []);

  useEffect(() => (enabled ? subscribeAdminTokenRefresh(() => setAuthEpoch((n) => n + 1)) : undefined), [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const params = new URLSearchParams(location.search);
    const popId = params.get('callPop');
    if (!popId) return;
    selectionSeqRef.current += 1;
    activeCallIdRef.current = popId;
    openedFromLinkRef.current = { callId: popId, at: Date.now() };
    dismissedRef.current.delete(popId);
    saveDismissed(dismissedRef.current);
    setDetail((prev) => (prev?.call_id === popId ? prev : null)); // no booking for the old caller while this one loads
    setOpen(true);
    void loadDetail(popId);
    params.delete('callPop');
    const qs = params.toString();
    navigate(`${location.pathname}${qs ? `?${qs}` : ''}`, { replace: true });
  }, [enabled, location.pathname, location.search, navigate, loadDetail, show]);

  useEffect(() => {
    hydrateActive();
    return () => activeAbortRef.current?.abort();
  }, [hydrateActive, authEpoch]);

  const onCallPop = useCallback((payload) => {
    // One call signals twice, at ring and at answer. A dismissed call stays dismissed.
    if (!payload?.call_id || dismissedRef.current.has(payload.call_id)) return;
    if (isOlderNews(withHangup(payload), activeCallIdRef.current, shownRef.current)) return;
    selectionSeqRef.current += 1;
    show(payload);
    setOpen(true);
    void loadDetail(payload.call_id);
  }, [loadDetail, show, withHangup]);

  // Only marks a card that is already up for this call. It never opens or replaces one.
  const onCallEnd = useCallback((payload) => {
    withHangup(payload);
    if (shownRef.current) show(shownRef.current, { keepLoading: true });
  }, [show, withHangup]);

  const elapsedSec = useElapsedSec(activeCall);

  const dismiss = useCallback(() => {
    selectionSeqRef.current += 1;
    detailSeqRef.current += 1;
    detailAbortRef.current?.abort();
    activeAbortRef.current?.abort();
    if (shownRef.current) { dismissedRef.current.add(shownRef.current.call_id); saveDismissed(dismissedRef.current); }
    show(null); setLoadingDetail(false); setOpen(false);
    hydrateActive({ openLive: false }); // a call this one was hiding comes back, on the bar only
  }, [hydrateActive, show]);
  const expire = useCallback((callId) => {
    if (shownRef.current?.call_id !== callId) return;
    // A tapped banner's call is still loading: only the old card goes.
    if (activeCallIdRef.current !== callId) show(null, { keepLoading: true }); else dismiss();
  }, [dismiss, show]);
  useCloseAfterHangup(activeCall, openedFromLinkRef, expire);

  // Labeled spam or a wrong number: it goes now, and the call it was hiding comes back.
  const onCallCleared = useCallback(({ call_id: id }) => { dismissedRef.current.add(id); expire(id); }, [expire]);
  useCallSocket({ enabled, authEpoch, onCallPop, onCallEnd, onCallCleared, onConnect: hydrateActive });

  const selectProperty = useCallback((propertyId) => loadDetail(activeCall?.call_id, propertyId), [activeCall?.call_id, loadDetail]);

  const matchedDetail = detail && activeCall && detail.call_id === activeCall.call_id ? detail : null;
  return { activeCall, detail: matchedDetail, loadingDetail, open, setOpen, elapsedSec, dismiss, selectProperty };
}
