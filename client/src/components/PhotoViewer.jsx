import { X } from 'lucide-react';
import { createPortal } from 'react-dom';
import useLockBodyScroll from '../hooks/useLockBodyScroll';
import useModalFocus from '../hooks/useModalFocus';

// One picture over the whole screen. A tap anywhere, Close or Escape goes back.
// `paper`: a shop picture, whose own white is then the whole screen's.
export default function PhotoViewer({ src, alt, onClose, paper = false }) {
  // Written out, because the dark theme turns the white classes dark and a shop picture stays white.
  const colors = paper ? { background: '#ffffff', color: '#18181b', borderColor: '#d4d4d8' } : { background: '#000000', color: '#ffffff', borderColor: 'rgb(255 255 255 / 0.4)' };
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
      style={{
        ...colors,
        position: 'fixed', inset: 0, zIndex: 1200,
        display: 'flex', flexDirection: 'column', gap: 12,
        padding: 'calc(12px + env(safe-area-inset-top, 0px)) 12px calc(12px + env(safe-area-inset-bottom, 0px))',
      }}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label="Close"
        className="border"
        style={{ ...colors, alignSelf: 'flex-end', display: 'grid', placeItems: 'center', flexShrink: 0, width: 48, height: 48, padding: 0, borderRadius: 12, cursor: 'pointer' }}
      >
        <X size={20} aria-hidden />
      </button>
      <img src={src} alt={alt} style={{ flex: 1, minHeight: 0, width: '100%', objectFit: 'contain', touchAction: 'pinch-zoom' }} />
    </div>,
    document.body,
  );
}
