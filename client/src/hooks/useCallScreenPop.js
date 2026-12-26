import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { io } from 'socket.io-client';
import { bindStaffSocketTokenExpiry, getAdminAuthToken, subscribeAdminTokenRefresh } from '../lib/adminAuth';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const DISMISSED_KEY = 'waves_call_screen_pop_dismissed';
const SCREEN_POP_EVENT = 'dispatch:call_screen_pop';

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
  if (!token) return null;
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    signal,
  });
  return res.ok ? res.json() : null;
}

export default function useCallScreenPop(enabled) {
  const location = useLocation();
  const navigate = useNavigate();
  const [activeCall, setActiveCall] = useState(null);
  const [detail, setDetail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [open, setOpen] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [authEpoch, setAuthEpoch] = useState(0);
  const dismissedRef = useRef(readDismissed());
  const detailSeqRef = useRef(0);
  const selectionSeqRef = useRef(0);
  const activeCallIdRef = useRef(null);
  const detailAbortRef = useRef(null);
  const activeAbortRef = useRef(null);

  const loadDetail = useCallback(async (callId, propertyId = null) => {
    if (!enabled || !callId || dismissedRef.current.has(callId)) return;
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    const seq = ++detailSeqRef.current;
    setLoadingDetail(true);
    try {
      const qs = propertyId ? `?propertyId=${encodeURIComponent(propertyId)}` : '';
      const json = await fetchPopJson(`/admin/call-screen-pop/${encodeURIComponent(callId)}${qs}`, controller.signal);
      if (controller.signal.aborted || seq !== detailSeqRef.current || dismissedRef.current.has(callId) || !json?.ok || !json.call) return;
      const c = json.call;
      activeCallIdRef.current = c.call_id;
      setDetail(c);
      setActiveCall((prev) => ({ ...(prev || {}), call_id: c.call_id, state: c.state, started_at: c.started_at, caller_name: c.caller_name, caller_type: c.caller_type, office_line: c.office_line }));
    } catch { /* non-fatal */ } finally { if (seq === detailSeqRef.current) setLoadingDetail(false); }
  }, [enabled]);

  const hydrateActive = useCallback(() => {
    if (!enabled) return;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    const snapSeq = selectionSeqRef.current;
    fetchPopJson('/admin/call-screen-pop/active', controller.signal).then((json) => {
      if (controller.signal.aborted || snapSeq !== selectionSeqRef.current || !json?.enabled || !Array.isArray(json.calls)) return;
      const next = json.calls.find((c) => c?.call_id && !dismissedRef.current.has(c.call_id));
      if (!next) return;
      const sameCall = activeCallIdRef.current === next.call_id;
      activeCallIdRef.current = next.call_id;
      setActiveCall(next);
      if (!sameCall) {
        setDetail(null);
        if (next.state === 'live' || next.state === 'ringing') setOpen(true);
        void loadDetail(next.call_id);
      }
    }).catch(() => {});
  }, [enabled, loadDetail]);

  useEffect(() => () => { detailAbortRef.current?.abort(); activeAbortRef.current?.abort(); }, []);

  useEffect(() => (enabled ? subscribeAdminTokenRefresh(() => setAuthEpoch((n) => n + 1)) : undefined), [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const params = new URLSearchParams(location.search);
    const popId = params.get('callPop');
    if (!popId) return;
    selectionSeqRef.current += 1;
    activeCallIdRef.current = popId;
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

  useEffect(() => {
    if (!enabled) return undefined;
    const token = getAdminAuthToken();
    if (!token) return undefined;
    const origin = socketOrigin();
    const opts = { auth: { token }, transports: ['websocket', 'polling'], reconnection: true };
    const socket = origin ? io(origin, opts) : io(opts);
    const onCallPop = (payload) => {
      // One call signals twice, at ring and at answer. A dismissed call stays dismissed.
      if (!payload?.call_id || dismissedRef.current.has(payload.call_id)) return;
      selectionSeqRef.current += 1;
      activeCallIdRef.current = payload.call_id;
      setDetail((prev) => (prev?.call_id === payload.call_id ? prev : null));
      setActiveCall(payload);
      setOpen(true);
      void loadDetail(payload.call_id);
    };
    socket.on(SCREEN_POP_EVENT, onCallPop);
    socket.on('connect', hydrateActive);
    const unbind = bindStaffSocketTokenExpiry(socket);
    return () => { socket.off(SCREEN_POP_EVENT, onCallPop); socket.off('connect', hydrateActive); unbind(); socket.disconnect(); };
  }, [enabled, authEpoch, loadDetail, hydrateActive]);

  useEffect(() => {
    const startMs = Date.parse(activeCall?.started_at || '');
    if (!Number.isFinite(startMs)) { setElapsedSec(0); return undefined; }
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
    tick();
    if (activeCall?.state === 'ended') return undefined;
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [activeCall?.started_at, activeCall?.state]);

  const dismiss = useCallback(() => {
    selectionSeqRef.current += 1;
    detailSeqRef.current += 1;
    activeCallIdRef.current = null;
    detailAbortRef.current?.abort();
    activeAbortRef.current?.abort();
    if (activeCall?.call_id) { dismissedRef.current.add(activeCall.call_id); saveDismissed(dismissedRef.current); }
    setActiveCall(null); setDetail(null); setLoadingDetail(false); setOpen(false);
  }, [activeCall?.call_id]);

  const selectProperty = useCallback((propertyId) => {
    if (activeCall?.call_id) void loadDetail(activeCall.call_id, propertyId);
  }, [activeCall?.call_id, loadDetail]);

  const matchedDetail = detail && activeCall && detail.call_id === activeCall.call_id ? detail : null;
  return { activeCall, detail: matchedDetail, loadingDetail, open, setOpen, elapsedSec, dismiss, selectProperty };
}
