// Shared Waves press-1 call bridge hook for Today / Actionable Arrival Sheet (owner 2026-10-06 + 2026-12-19).
// Uses POST /api/tech/line/call exclusively when the signed-in staff member holds a Waves line; never falls back to personal tel:.
import { useCallback, useEffect, useRef, useState } from 'react';
import useLockedConfirm from '../../hooks/useLockedConfirm';
import { serviceWindowLabel } from './routeStops';

const CALL_LOCK_MS = 15000;

function formatCallPrompt(service, lineLabel) {
  const name = service.customerName || service.customer_name || 'the customer';
  const svcType = service.serviceTypeDisplay || service.serviceType || service.service_type || '';
  const meta = [svcType, serviceWindowLabel(service) || ''].filter(Boolean).join(', ');
  return `Ring your phone, then connect you to ${name}${meta ? ` (${meta})` : ''} from ${lineLabel}?`;
}

export default function useWavesBridgeCall({ techLine, request, onBusyChange = null }) {
  const [state, setState] = useState({ busy: false, serviceId: null, note: '', error: '' });
  const [confirmAndRun, confirmDialog] = useLockedConfirm();
  const timerRef = useRef(null);

  useEffect(() => () => clearTimeout(timerRef.current), []);
  useEffect(() => { onBusyChange?.(state.busy); }, [state.busy, onBusyChange]);

  const canCall = Boolean(techLine && !techLine.unknown && techLine.line && techLine.canCall);
  const lineLabel = techLine?.line?.formatted || '';

  const startCall = useCallback(async (service) => {
    if (!canCall || state.busy || !service?.id || !request) return false;
    let started = false;
    await confirmAndRun(formatCallPrompt(service, lineLabel), { title: 'Start bridge call?', confirmLabel: 'Call now' }, async () => {
      setState({ busy: true, serviceId: service.id, note: '', error: '' });
      try {
        await request('/tech/line/call', { method: 'POST', body: JSON.stringify({ scheduledServiceId: service.id }) });
        setState({ busy: true, serviceId: service.id, note: 'Ringing your phone — press 1 to connect.', error: '' });
        clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setState((prev) => ({ ...prev, busy: false })), CALL_LOCK_MS);
        started = true;
      } catch (err) {
        setState({ busy: false, serviceId: service.id, note: '', error: String(err?.message || err || 'Could not start call.').slice(0, 160) });
      }
    });
    return started;
  }, [canCall, state.busy, request, lineLabel, confirmAndRun]);

  const forService = useCallback((service) => {
    const id = service?.id ? String(service.id) : '';
    const same = Boolean(id && String(state.serviceId || '') === id);
    return {
      canCall: Boolean(canCall && id),
      lineLabel,
      busy: state.busy,
      note: same ? state.note : '',
      error: same ? state.error : '',
      onCall: () => startCall(service),
    };
  }, [canCall, lineLabel, state, startCall]);

  return { canCall, lineLabel, busy: state.busy, forService, confirmDialog };
}
