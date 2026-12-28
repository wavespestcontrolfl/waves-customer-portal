import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { io } from 'socket.io-client';
import { bindStaffSocketTokenExpiry, getAdminAuthToken, subscribeAdminTokenRefresh } from '../lib/adminAuth';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const DISMISSED_KEY = 'waves_call_screen_pop_dismissed';
const SCREEN_POP_EVENT = 'dispatch:call_screen_pop';
const SCREEN_POP_END_EVENT = 'dispatch:call_screen_pop_ended';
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
  });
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

// A late signal for a call that is over must not push aside the call on screen, unless that one is over too and older
// (a quick missed call whose hang-up beat its own ring signal).
function isLateSignal(call, shownId, shown) {
  if (call.state !== 'ended' || !shownId || shownId === call.call_id) return false;
  return shown?.state !== 'ended' || Date.parse(call.started_at) <= Date.parse(shown.started_at);
}

function useCallSocket({ enabled, authEpoch, onCallPop, onCallEnd, onConnect }) {
  useEffect(() => {
    if (!enabled) return undefined;
    const token = getAdminAuthToken();
    if (!token) return undefined;
    const origin = socketOrigin();
    const opts = { auth: { token }, transports: ['websocket', 'polling'], reconnection: true };
    const socket = origin ? io(origin, opts) : io(opts);
    const handlers = { [SCREEN_POP_EVENT]: onCallPop, [SCREEN_POP_END_EVENT]: onCallEnd, connect: onConnect };
    Object.entries(handlers).forEach(([event, handler]) => socket.on(event, handler));
    const unbind = bindStaffSocketTokenExpiry(socket);
    return () => {
      Object.entries(handlers).forEach(([event, handler]) => socket.off(event, handler));
      unbind();
      socket.disconnect();
    };
  }, [enabled, authEpoch, onCallPop, onCallEnd, onConnect]);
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
  const activeCallRef = useRef(null);
  activeCallRef.current = activeCall;
  const detailAbortRef = useRef(null);
  const activeAbortRef = useRef(null);
  const propertyIdRef = useRef(null);
  const openedFromLinkRef = useRef(null);
  const withHangup = useHangupMemory();

  const loadDetail = useCallback(async (callId, propertyId = null) => {
    if (!enabled || !callId || dismissedRef.current.has(callId)) return;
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
      // The server no longer serves this call (a quarantined recording), so its card goes too.
      if (json.gone) { dismissedRef.current.add(callId); setActiveCall((prev) => (prev?.call_id === callId ? null : prev)); }
      if (!json.call) return;
      const c = json.call;
      activeCallIdRef.current = c.call_id;
      propertyIdRef.current = c.selected_property_id;
      setDetail(c);
      setActiveCall((prev) => withHangup({ ...prev, call_id: c.call_id, state: c.state, started_at: c.started_at, ended_at: c.ended_at, caller_name: c.caller_name, caller_type: c.caller_type, office_line: c.office_line }));
    } catch { /* non-fatal */ } finally { if (seq === detailSeqRef.current) setLoadingDetail(false); }
  }, [enabled, withHangup]);

  const hydrateActive = useCallback(() => {
    if (!enabled) return;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    const snapSeq = selectionSeqRef.current;
    fetchPopJson('/admin/call-screen-pop/active', controller.signal).then((json) => {
      if (controller.signal.aborted || snapSeq !== selectionSeqRef.current || !json.enabled || !Array.isArray(json.calls)) return;
      const next = json.calls.find((c) => c?.call_id && !dismissedRef.current.has(c.call_id));
      // The list drops a call 15 minutes after hang-up, so a card still open here asks about its own call.
      if (!next) { void loadDetail(activeCallIdRef.current, propertyIdRef.current); return; }
      const sameCall = activeCallIdRef.current === next.call_id;
      activeCallIdRef.current = next.call_id;
      setActiveCall(withHangup(next));
      if (!sameCall) {
        setDetail(null);
        if (next.state === 'live' || next.state === 'ringing') setOpen(true);
        void loadDetail(next.call_id);
      }
    }).catch(() => {});
  }, [enabled, loadDetail, withHangup]);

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
    setDetail((prev) => (prev?.call_id === popId ? prev : null));
    setOpen(true);
    void loadDetail(popId);
    params.delete('callPop');
    const qs = params.toString();
    navigate(`${location.pathname}${qs ? `?${qs}` : ''}`, { replace: true });
  }, [enabled, location.pathname, location.search, navigate, loadDetail]);

  useEffect(() => {
    hydrateActive();
    return () => activeAbortRef.current?.abort();
  }, [hydrateActive, authEpoch]);

  const onCallPop = useCallback((payload) => {
    // One call signals twice, at ring and at answer. A dismissed call stays dismissed.
    if (!payload?.call_id || dismissedRef.current.has(payload.call_id)) return;
    const call = withHangup(payload);
    if (isLateSignal(call, activeCallIdRef.current, activeCallRef.current)) return;
    selectionSeqRef.current += 1;
    activeCallIdRef.current = payload.call_id;
    setDetail((prev) => (prev?.call_id === payload.call_id ? prev : null));
    setActiveCall(call);
    setOpen(true);
    void loadDetail(payload.call_id);
  }, [loadDetail, withHangup]);

  // Only marks a card that is already up for this call. It never opens or replaces one.
  const onCallEnd = useCallback((payload) => {
    withHangup(payload);
    setActiveCall((prev) => (prev ? withHangup(prev) : prev));
  }, [withHangup]);

  useCallSocket({ enabled, authEpoch, onCallPop, onCallEnd, onConnect: hydrateActive });

  const elapsedSec = useElapsedSec(activeCall);

  const dismiss = useCallback(() => {
    selectionSeqRef.current += 1;
    detailSeqRef.current += 1;
    activeCallIdRef.current = null;
    detailAbortRef.current?.abort();
    activeAbortRef.current?.abort();
    if (activeCall?.call_id) { dismissedRef.current.add(activeCall.call_id); saveDismissed(dismissedRef.current); }
    setActiveCall(null); setDetail(null); setLoadingDetail(false); setOpen(false);
  }, [activeCall?.call_id]);
  // The card may run out while another call is loading, or while a reconnect is asking for newer calls. Neither is lost.
  const expire = useCallback((callId) => {
    setActiveCall((prev) => (prev?.call_id === callId ? null : prev));
    if (activeCallIdRef.current === callId) { dismiss(); hydrateActive(); }
  }, [dismiss, hydrateActive]);
  useCloseAfterHangup(activeCall, openedFromLinkRef, expire);

  const selectProperty = useCallback((propertyId) => loadDetail(activeCall?.call_id, propertyId), [activeCall?.call_id, loadDetail]);

  const matchedDetail = detail && activeCall && detail.call_id === activeCall.call_id ? detail : null;
  return { activeCall, detail: matchedDetail, loadingDetail, open, setOpen, elapsedSec, dismiss, selectProperty };
}
