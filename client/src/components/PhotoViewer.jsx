import { X } from 'lucide-react';
import { createPortal } from 'react-dom';
import useLockBodyScroll from '../hooks/useLockBodyScroll';
import useModalFocus from '../hooks/useModalFocus';

// One picture over the whole screen. A tap anywhere, Close or Escape goes back.
// `paper`: a shop picture, whose own white is then the whole screen's.
export default function PhotoViewer({ src, alt, onClose, paper = false }) {
  const colors = paper ? 'bg-white text-zinc-900' : 'bg-black text-white';
  const dialogRef = useModalFocus(true, onClose);
  useLockBodyScroll(true);
  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      // A tap here must not also reach the row under it: React sends it up through the portal.
      onClick={(event) => { event.stopPropagation(); onClose(); }}
      className={colors}
      style={{
        position: 'fixed', inset: 0, zIndex: 1200,
        display: 'flex', flexDirection: 'column', gap: 12,
        padding: 'calc(12px + env(safe-area-inset-top, 0px)) 12px calc(12px + env(safe-area-inset-bottom, 0px))',
      }}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label="Close"
        className={`border ${paper ? 'border-zinc-300' : 'border-white/40'} ${colors}`}
        style={{ alignSelf: 'flex-end', display: 'grid', placeItems: 'center', flexShrink: 0, width: 48, height: 48, padding: 0, borderRadius: 12, cursor: 'pointer' }}
      >
        <X size={20} aria-hidden />
      </button>
      <img src={src} alt={alt} style={{ flex: 1, minHeight: 0, width: '100%', objectFit: 'contain', touchAction: 'pinch-zoom' }} />
    </div>,
    document.body,
  );
}
