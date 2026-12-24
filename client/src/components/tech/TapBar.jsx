// client/src/components/tech/TapBar.jsx
//
// The completion sheets' one bar (owner 2026-12-24): the Waves face and the bar's own title at rest, with its mic
// shown only while the bar is in use. Tips and Blog post search with it; the review text and the follow-up text type
// in it (`multiline`), with their other controls (`children`) shown under it while it is open.
import React, { useState } from 'react';
import { Textarea, SearchInput, cn } from '../ui';
import { WavesFace } from '../WavesIcons';
import DictationButton from './DictationButton';

// Buttons that show while their box is tapped, and stay while the mic works. A press keeps the caret in the box.
// They are hidden, not removed: words can land while the mic records.
export function TapTools({ busy, className, children }) {
  return (
    <span className={cn('tech-tap-tools', className)} data-keep={busy ? 'true' : undefined} onMouseDown={(e) => { if (e.currentTarget.contains(e.target)) e.preventDefault(); }}>
      {children}
    </span>
  );
}

// A search takes the words without the full stop the transcriber ends on.
const asSearch = (text) => String(text || '').replace(/[.\s]+$/, '');

export default function TapBar({ title, label, value, locked = false, serviceId, multiline = false, onChange, onFocus }) {
  const [busy, setBusy] = useState(false);
  const typed = String(value || '');
  const heard = (text) => onChange(multiline && typed.trim() ? `${typed.trimEnd()} ${text}` : (multiline ? text : asSearch(text)));
  const edit = (e) => onChange(e.target.value);
  return (
    <div className={cn('tech-product-bar tech-tap', multiline && 'tech-product-bar--text')} data-own-mic="true">
      {multiline ? (
        <>
          <WavesFace className="tech-product-bar-face text-ink-tertiary" />
          <Textarea className="tech-product-bar-text" rows={typed ? 2 : 1} aria-label={label} placeholder={title} disabled={locked} value={typed} onFocus={onFocus} onChange={edit} />
        </>
      ) : (
        <SearchInput density="touch" className="tech-product-bar-search" aria-label={label} restHint={title} disabled={locked} value={typed} onChange={edit} />
      )}
      <TapTools busy={busy}>
        <DictationButton onAppend={heard} onActiveChange={setBusy} size={40} title={`Talk: ${title}`} disabled={locked} uploadServiceId={serviceId} />
      </TapTools>
    </div>
  );
}
