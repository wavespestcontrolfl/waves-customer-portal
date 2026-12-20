import { useCallback, useEffect, useState } from 'react';
import { getAdminAuthToken } from '../lib/adminAuth';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const SDS_CACHE_KEY = 'waves_tech_sds_cache_v1';

// Module-level in-flight flush lock keyed by reporter so dual entry points
// (Messages -> Emergency and Today -> SOS) never double-flush the same outbox.
const activeFlushes = new Map();

const outboxKeyFor = (reporterId) => `waves_tech_sos_outbox_v2:${reporterId || 'anon'}`;
const metaKeyFor = (reporterId) => `waves_tech_emergency_meta_v1:${reporterId || 'anon'}`;

function makeUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === 'x' ? r : ((r & 0x3) | 0x8)).toString(16);
  });
}

function readJsonStorage(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonStorage(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

async function postSosAlert(payload) {
  const token = getAdminAuthToken();
  const res = await fetch(`${API_BASE}/tech/sos/alert`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json();
}

function sanitizeFieldLeadMeta(emergency) {
  if (!emergency || typeof emergency !== 'object') return null;
  const tel = typeof emergency.fieldLeadTel === 'string' && /^tel:\+1\d{10}$/.test(emergency.fieldLeadTel)
    ? emergency.fieldLeadTel
    : null;
  const phone = typeof emergency.fieldLeadPhone === 'string' ? emergency.fieldLeadPhone.trim() : null;
  const name = typeof emergency.fieldLeadName === 'string' && emergency.fieldLeadName.trim()
    ? emergency.fieldLeadName.trim()
    : 'Adam';
  return { fieldLeadName: name, fieldLeadPhone: tel ? phone : null, fieldLeadTel: tel };
}

async function flushReporterOutbox(outboxKey, onDelivered) {
  const queued = readJsonStorage(outboxKey, []);
  if (!queued.length) return;
  if (activeFlushes.has(outboxKey)) return activeFlushes.get(outboxKey);
  const run = (async () => {
    const ackedIds = new Set();
    await Promise.allSettled(queued.map(async (item) => {
      await postSosAlert(item);
      ackedIds.add(item.incidentId);
    }));
    if (!ackedIds.size) return;
    const remaining = readJsonStorage(outboxKey, []).filter((item) => !ackedIds.has(item.incidentId));
    writeJsonStorage(outboxKey, remaining);
    if (!remaining.length) onDelivered();
  })();
  activeFlushes.set(outboxKey, run);
  try {
    await run;
  } finally {
    activeFlushes.delete(outboxKey);
  }
}

async function submitReporterAlert({ outboxKey, category, note, serviceId, setStatus }) {
  const payload = {
    incidentId: makeUuid(),
    occurredAt: new Date().toISOString(),
    category,
    note: String(note || '').trim(),
    serviceId,
  };
  const saved = writeJsonStorage(outboxKey, [...readJsonStorage(outboxKey, []), payload]);
  try {
    await postSosAlert(payload);
    const remaining = readJsonStorage(outboxKey, []).filter((item) => item.incidentId !== payload.incidentId);
    writeJsonStorage(outboxKey, remaining);
    setStatus({ text: 'Alert recorded in office bell. Call Adam or the office now if urgent.' });
    return true;
  } catch {
    // No signal, a server fault and an expired sign-in all end here: the office knows nothing yet.
    setStatus({ error: true, retry: saved, text: saved
      ? 'The office has not received this alert yet. It is saved on this phone. Call now.'
      : 'Alert could not be saved. Call 911, Adam, or the office directly now.' });
    return false;
  }
}

export default function useEmergencySosOutbox({ active = true, enabled = true, reporterId = null, serviceId = null } = {}) {
  const outboxKey = outboxKeyFor(reporterId);
  const metaKey = metaKeyFor(reporterId);
  const [sdsList, setSdsList] = useState(() => (enabled ? readJsonStorage(SDS_CACHE_KEY, []) : []));
  const [fieldLead, setFieldLead] = useState(() => (enabled ? readJsonStorage(metaKey, null) : null));
  const [status, setStatus] = useState(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (enabled) setFieldLead(readJsonStorage(metaKey, null));
  }, [enabled, metaKey]);

  const flushOutbox = useCallback(
    () => flushReporterOutbox(outboxKey, () => setStatus({ text: 'Queued alert recorded in office bell. Call Adam or the office if urgent.' })),
    [outboxKey],
  );

  useEffect(() => {
    if (!enabled) return undefined;
    flushOutbox();
    const onOnline = () => { flushOutbox(); };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [enabled, flushOutbox]);

  useEffect(() => {
    if (!enabled || !active) return undefined;
    let mounted = true;
    flushOutbox();
    fetch(`${API_BASE}/tech/mix-plan/sds-index`, { headers: { Authorization: `Bearer ${getAdminAuthToken()}` } })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!mounted || !data) return;
        if (Array.isArray(data.products)) {
          setSdsList(data.products);
          writeJsonStorage(SDS_CACHE_KEY, data.products);
        }
        const meta = sanitizeFieldLeadMeta(data.emergency);
        if (meta) {
          setFieldLead(meta);
          writeJsonStorage(metaKey, meta);
        }
      })
      .catch(() => {});
    return () => { mounted = false; };
  }, [enabled, active, flushOutbox, metaKey]);

  const sendOfficeAlert = useCallback(async ({ category, note }) => {
    setSending(true);
    setStatus(null);
    try {
      return await submitReporterAlert({ outboxKey, category, note, serviceId, setStatus });
    } finally {
      setSending(false);
    }
  }, [outboxKey, serviceId]);

  return { sdsList, fieldLead, status, sending, sendOfficeAlert, retryAlert: flushOutbox };
}
