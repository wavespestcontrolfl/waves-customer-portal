import { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { apiErrorMessage } from './seriesMove';
import { requestReason } from '../../lib/requestReason';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const MENU_EDGE_GAP = 8;

function horizontalMenuBox(rect, minWidth) {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 0;
  if (!vw) return { left: rect.left, minWidth };
  const avail = Math.max(0, vw - MENU_EDGE_GAP * 2);
  const maxEdge = Math.max(MENU_EDGE_GAP, vw - minWidth - MENU_EDGE_GAP);
  if (rect.left > vw / 2) {
    const right = Math.min(Math.max(MENU_EDGE_GAP, vw - rect.right), maxEdge);
    const maxWidth = Math.min(avail, Math.max(0, vw - right - MENU_EDGE_GAP));
    return { right, minWidth: Math.min(minWidth, maxWidth), maxWidth };
  }
  const left = Math.min(Math.max(MENU_EDGE_GAP, rect.left), maxEdge);
  const maxWidth = Math.min(avail, Math.max(0, vw - left - MENU_EDGE_GAP));
  return { left, minWidth: Math.min(minWidth, maxWidth), maxWidth };
}

function verticalMenuBox(rect, maxHeight) {
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 0;
  if (!vh) return { top: rect.bottom + 4, maxHeight };
  const spaceBelow = Math.max(0, vh - rect.bottom - 4 - MENU_EDGE_GAP);
  const spaceAbove = Math.max(0, rect.top - 4 - MENU_EDGE_GAP);
  if (spaceBelow < 160 && spaceAbove > spaceBelow) {
    return { bottom: Math.max(MENU_EDGE_GAP, vh - rect.top + 4), maxHeight: Math.min(maxHeight, Math.max(96, spaceAbove)) };
  }
  return { top: Math.max(MENU_EDGE_GAP, rect.bottom + 4), maxHeight: Math.min(maxHeight, Math.max(96, spaceBelow)) };
}

export function anchoredMenuStyle(rect, { minWidth = 160, maxHeight = 240 } = {}) {
  if (!rect || (rect.width <= 0 && rect.height <= 0)) {
    return {
      position: 'absolute',
      top: '100%',
      left: 0,
      marginTop: 4,
      zIndex: 9999,
      minWidth,
      maxWidth: `calc(100vw - ${MENU_EDGE_GAP * 2}px)`,
      maxHeight,
      overflowY: 'auto',
    };
  }
  return {
    position: 'fixed',
    zIndex: 9999,
    overflowY: 'auto',
    ...horizontalMenuBox(rect, minWidth),
    ...verticalMenuBox(rect, maxHeight),
  };
}

function shouldKeepMenuOpen(e, ref, triggerRef, allowTrigger) {
  if (!(e.target instanceof Node)) return false;
  return Boolean(ref.current?.contains(e.target) || (allowTrigger && triggerRef?.current?.contains(e.target)));
}

export function useDismissFloatingMenu(ref, onClose, enabled = true, triggerRef = null, dismissDisabled = false) {
  const stateRef = useRef({ onClose, dismissDisabled });
  useEffect(() => {
    stateRef.current = { onClose, dismissDisabled };
  }, [onClose, dismissDisabled]);

  useEffect(() => {
    if (!enabled) return;
    ref.current?.querySelector?.('button:not([disabled])')?.focus?.({ preventScroll: true });
  }, [ref, enabled]);

  useEffect(() => {
    if (!enabled) return undefined;
    const tryClose = () => {
      if (stateRef.current.dismissDisabled) return false;
      stateRef.current.onClose?.();
      return true;
    };
    const onPointerDown = (e) => {
      if (!shouldKeepMenuOpen(e, ref, triggerRef, true)) tryClose();
    };
    const onScroll = (e) => {
      if (!shouldKeepMenuOpen(e, ref, triggerRef, false)) tryClose();
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && tryClose()) {
        triggerRef?.current?.querySelector?.('button')?.focus?.({ preventScroll: true });
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('scroll', onScroll, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [ref, enabled, triggerRef]);
}

export default function InlineTechPicker({ serviceId, currentTechId, technicians = [], onAssigned, onClose, anchorRect, triggerRef = null, embedded = false }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ref = useRef(null);

  useDismissFloatingMenu(ref, onClose, !embedded, triggerRef, busy);

  const assign = async (techId) => {
    setBusy(true);
    setError('');
    try {
      const token = localStorage.getItem('waves_admin_token');
      const res = await fetch(`${API_BASE}/admin/schedule/${serviceId}/assign`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ technicianId: techId || null }),
      });
      if (!res.ok) throw new Error(requestReason("", res.status, 'PUT'));
      onAssigned?.(techId);
      onClose();
    } catch (e) {
      // Stay open and say why — closing as if it had worked left the
      // dispatcher believing the reassignment happened.
      setError(apiErrorMessage(e, "Couldn't assign — try again"));
    }
    setBusy(false);
  };

  const hasLayoutRect = Boolean(anchorRect && (anchorRect.width > 0 || anchorRect.height > 0));
  const style = embedded ? { minWidth: 160, maxHeight: 240, overflowY: 'auto' } : anchoredMenuStyle(anchorRect, { minWidth: 160, maxHeight: 240 });

  const picker = (
    <div
      ref={ref}
      className="bg-white border-hairline border-zinc-300 rounded-sm shadow-lg overflow-hidden"
      style={style}
    >
      <button
        type="button"
        onClick={() => assign(null)}
        disabled={busy || !currentTechId}
        className="w-full text-left px-3 py-2 text-14 text-zinc-500 hover:bg-zinc-50 disabled:opacity-40 border-b border-hairline border-zinc-100"
      >
        Unassign
      </button>
      {technicians.map(t => (
        <button
          key={t.id}
          type="button"
          onClick={() => assign(t.id)}
          disabled={busy || t.id === currentTechId}
          className="w-full text-left px-3 py-2 text-14 text-zinc-900 hover:bg-zinc-50 disabled:bg-zinc-50 disabled:text-zinc-400 border-b border-hairline border-zinc-100"
        >
          {t.name}
          {t.id === currentTechId && <span className="ml-1 text-14 text-zinc-400">(current)</span>}
        </button>
      ))}
      {technicians.length === 0 && (
        <div className="px-3 py-2 text-14 text-zinc-400">No technicians available</div>
      )}
      {error && (
        <div role="alert" className="px-3 py-2 text-14 text-alert-fg border-t border-hairline border-zinc-100">
          {error}
        </div>
      )}
    </div>
  );

  return hasLayoutRect && !embedded && typeof document !== 'undefined' ? createPortal(picker, document.body) : picker;
}
