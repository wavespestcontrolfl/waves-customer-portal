import { X } from 'lucide-react';
import React from 'react';
import { createPortal } from 'react-dom';
import { useAdminPortalShellClass, useFieldPortalClass } from '../tech/fieldPortal';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';

// What opens over a stop's screen: a product, the tank, the SOP. `D`: the stop panel's colors, which hold in Today too.
export default function StopSheet({ title, onClose, D, footer = null, children }) {
  const panelRef = useModalFocus(true, onClose);
  useLockBodyScroll();
  const adminClass = useAdminPortalShellClass();
  const fieldClass = useFieldPortalClass();
  return createPortal(<div className={adminClass || fieldClass} onClick={(event) => event.stopPropagation()} style={{ position: 'fixed', inset: 0, zIndex: 1100, background: 'rgba(24,24,27,0.35)' }}>
    <section ref={panelRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}
      style={{ position: 'absolute', right: 0, top: 0, height: '100%', width: '100%', maxWidth: 600, background: D.card, color: D.heading, display: 'flex', flexDirection: 'column', outline: 'none', boxSizing: 'border-box', fontSize: 14, lineHeight: 1.6 }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: 'calc(16px + env(safe-area-inset-top, 0px)) 20px 16px', borderBottom: `1px solid ${D.border}` }}>
        <h2 style={{ fontSize: 18, fontWeight: 500, margin: 0 }}>{title}</h2>
        <button type="button" onClick={onClose} aria-label="Close" style={{ display: 'grid', placeItems: 'center', flexShrink: 0, width: 48, height: 48, padding: 0, border: 'none', background: 'transparent', color: D.heading, cursor: 'pointer' }}><X size={20} aria-hidden /></button>
      </header>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: footer ? 20 : '20px 20px 140px', overflowWrap: 'anywhere' }}>{children}</div>
      {footer && <footer style={{ padding: '12px 20px calc(12px + env(safe-area-inset-bottom, 0px))', borderTop: `1px solid ${D.border}` }}>{footer}</footer>}
    </section>
  </div>, document.body);
}
