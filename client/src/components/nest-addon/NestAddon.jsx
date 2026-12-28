/**
 * Mud Dauber Nest Removal on an upcoming pest visit (GATE_MUD_DAUBER_ADDON): the row on the app's Next Visit card and on the
 * appointment page, and the sheet it opens. The server decides whether nests are offered (`nests`: { count, unitPrice, max });
 * without it nothing renders. Nothing is charged here: the visit bills the nests removed when it is completed.
 */
import { useState } from 'react';
import { createPortal } from 'react-dom';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useModalFocus from '../../hooks/useModalFocus';
import { CUSTOMER_SURFACE as S } from '../../theme-customer';
import { FONTS } from '../../theme-brand';
import Icon from '../Icon';

const NAVY = '#04395E';
const PROSE = { margin: '0 0 12px', fontSize: 16, lineHeight: 1.5, color: NAVY };
const SPLIT = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 };
const LINE = { borderTop: `1px solid ${S.border}`, marginTop: 16, paddingTop: 16 };
const SQUARE = {
  width: 48, height: 48, borderRadius: 8, border: `1px solid ${S.borderStrong}`, background: S.surface, color: NAVY,
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 20, fontWeight: 700, cursor: 'pointer', flexShrink: 0,
};

// The visit's calendar day as sent ("2027-01-11…"), never shifted by the phone's zone.
function shortDate(date) {
  const day = new Date(`${String(date || '').slice(0, 10)}T12:00:00Z`);
  return Number.isNaN(day.getTime()) ? 'your visit' : day.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

const saveLabel = (count, was) => (!was ? 'Add to my visit' : count ? 'Save' : 'Remove from my visit');

function NestCount({ count, min, max, onChange }) {
  return (
    <div style={{ ...SPLIT, marginTop: 20 }}>
      <span style={{ fontSize: 16, fontWeight: 700, color: NAVY }}>How many nests?</span>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 12 }}>
        <button type="button" aria-label="One less nest" disabled={count <= min} onClick={() => onChange(count - 1)} style={{ ...SQUARE, opacity: count <= min ? 0.4 : 1 }}>−</button>
        <span aria-live="polite" style={{ minWidth: 28, textAlign: 'center', fontSize: 20, fontWeight: 700, color: NAVY }}>{count}</span>
        <button type="button" aria-label="One more nest" disabled={count >= max} onClick={() => onChange(count + 1)} style={{ ...SQUARE, opacity: count >= max ? 0.4 : 1 }}>+</button>
      </span>
    </div>
  );
}

function NestSheet({ nests, date, isRecurring, onSave, onClose, onChanged }) {
  useLockBodyScroll(true);
  const dialogRef = useModalFocus(true, onClose);
  const [count, setCount] = useState(nests.count || 1);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(count, nests.count);
      await onChanged();
      onClose();
    } catch (err) {
      setError(err?.status === 409 && err.message ? err.message : "We couldn't save that just now. Please try again.");
      setSaving(false);
      // The visit changed somewhere else: the row behind the sheet shows the new count.
      if (err?.status === 409) void onChanged();
    }
  };
  return createPortal(
    <div data-glass-scrim="" style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(15,23,42,0.48)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 'calc(16px + env(safe-area-inset-top, 0px)) 16px calc(16px + env(safe-area-inset-bottom, 0px))' }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Mud Dauber Nest Removal" data-glass="modal"
        style={{ width: '100%', maxWidth: 440, maxHeight: '100%', overflowY: 'auto', background: S.page, border: `1px solid ${S.border}`, borderRadius: 8, padding: 20, fontFamily: FONTS.body, color: NAVY }}>
        <div style={{ ...SPLIT, alignItems: 'flex-start', marginBottom: 12 }}>
          <div style={{ fontSize: 20, fontWeight: 700, fontFamily: FONTS.heading, lineHeight: 1.3, paddingTop: 10 }}>Mud Dauber Nest Removal</div>
          <button type="button" aria-label="Close" onClick={onClose} style={SQUARE}><Icon name="close" size={16} strokeWidth={2} /></button>
        </div>
        <p style={PROSE}>We mechanically extract each mud nest, then hand-scrub the surface with a vinegar solution to break down leftover mud and residue. Faint staining can remain on stucco or paint.</p>
        {isRecurring && <p style={PROSE}>Your regular pest visits already include basic knockdown of small nests. This adds full extraction and surface detailing.</p>}
        <NestCount count={count} min={nests.count ? 0 : 1} max={nests.max} onChange={setCount} />
        <div style={{ ...SPLIT, ...LINE }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 700 }}>Added to {shortDate(date)}</div>
            <div style={{ fontSize: 14, color: S.muted }}>You pay after the visit</div>
          </div>
          <div style={{ fontSize: 26, fontWeight: 700 }}>${count * nests.unitPrice}</div>
        </div>
        {error && <div role="alert" style={{ marginTop: 12, fontSize: 16, lineHeight: 1.5, color: '#A83B34' }}>{error}</div>}
        <button type="button" onClick={save} disabled={saving || count === nests.count} data-glass-accent="" data-glass-size="primary"
          style={{ width: '100%', minHeight: 48, marginTop: 20, borderRadius: 8, border: 'none', background: '#FFD700', color: NAVY, fontSize: 16, fontWeight: 700, fontFamily: FONTS.ui, cursor: 'pointer', opacity: saving || count === nests.count ? 0.6 : 1 }}>
          {saving ? 'Saving…' : saveLabel(count, nests.count)}
        </button>
      </div>
    </div>,
    document.body,
  );
}

/** `onSave(count, was)` writes; `onChanged()` re-reads the visit. */
export default function NestAddon({ nests, date, isRecurring, onSave, onChanged }) {
  const [open, setOpen] = useState(false);
  if (!nests) return null;
  const { count, unitPrice } = nests;
  return (
    <div style={{ ...LINE, paddingTop: 8 }}>
      <button type="button" onClick={() => setOpen(true)} style={{ ...SPLIT, width: '100%', minHeight: 56, padding: 0, background: 'none', border: 'none', textAlign: 'left', color: NAVY, fontFamily: FONTS.body, cursor: 'pointer' }}>
        <span>
          <span style={{ display: 'block', fontSize: 16, fontWeight: 700 }}>{count ? `Mud dauber nests: ${count} added` : 'Mud dauber nests'}</span>
          <span style={{ display: 'block', marginTop: 2, fontSize: 14, color: S.muted }}>{count ? `$${count * unitPrice}, you pay after the visit` : `$${unitPrice} a nest, done at this visit`}</span>
        </span>
        {count ? <span style={{ fontSize: 16, fontWeight: 700, textDecoration: 'underline' }}>Change</span> : <Icon name="chevronRight" size={18} />}
      </button>
      {open && <NestSheet nests={nests} date={date} isRecurring={isRecurring} onSave={onSave} onChanged={onChanged} onClose={() => setOpen(false)} />}
    </div>
  );
}
