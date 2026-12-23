import React from 'react';
import { COLORS } from '../../theme-brand';
import { CUSTOMER_SURFACE } from '../../theme-customer';

function visitPillStyle(active) {
  return {
    flex: 'none', minHeight: 44, padding: '4px 14px', borderRadius: 999, fontSize: 14, cursor: 'pointer', whiteSpace: 'nowrap',
    fontWeight: active ? 600 : 500,
    border: `1px solid ${active ? COLORS.glassNavy : CUSTOMER_SURFACE.border}`,
    background: active ? COLORS.glassNavy : '#fff',
    color: active ? '#fff' : COLORS.glassNavy,
  };
}

// Which earlier visit to compare with, by date. The dates scroll sideways: a customer with a year of visits would
// otherwise push the photo off the screen.
export default function LawnSliderControls({ priors = [], activeIdx = 0, onSelectIdx }) {
  if (priors.length < 2) return null;
  return (
    <div role="group" aria-label="Choose the earlier visit" style={{ display: 'flex', alignItems: 'center', gap: 6, overflowX: 'auto', scrollbarWidth: 'none', marginBottom: 10 }}>
      <span style={{ flex: 'none', fontSize: 14, color: 'var(--muted, #3F4A65)', fontWeight: 500 }}>Compare with:</span>
      {priors.map((frame, idx) => (
        <button key={frame.date} type="button" aria-pressed={idx === activeIdx} onClick={() => onSelectIdx(idx)} style={visitPillStyle(idx === activeIdx)}>
          {frame.label}
        </button>
      ))}
    </div>
  );
}
