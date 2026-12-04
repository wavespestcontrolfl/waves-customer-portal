import React from 'react';

export default function LawnSliderControls({
  priors = [],
  activeIdx = 0,
  onSelectIdx,
  formatLabel,
  hasLightMatch = false,
  showLightMatched = true,
  onToggleLightMatch,
  accentColor = '#1E3A5F',
  borderColor = '#E2E8F0',
  textColor = '#0F172A',
  mutedColor = '#64748B',
  showPrefix = false,
}) {
  if (priors.length < 2 && !hasLightMatch) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10 }}>
      {priors.length >= 2 ? (
        <div role="group" aria-label="Choose comparison visit" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          {showPrefix ? <span style={{ fontSize: 14, color: mutedColor, fontWeight: 500 }}>Compare:</span> : null}
          {priors.map((frame, idx) => {
            const active = idx === activeIdx;
            return (
              <button
                key={`${frame.assessmentId || frame.date || frame.label || idx}-${idx}`}
                type="button"
                aria-pressed={active}
                onClick={() => onSelectIdx(idx)}
                style={{
                  minHeight: 34, padding: '4px 11px', borderRadius: 999, fontSize: 14, fontWeight: active ? 600 : 500,
                  border: `1px solid ${active ? accentColor : borderColor}`,
                  background: active ? accentColor : '#fff',
                  color: active ? '#fff' : textColor,
                  cursor: 'pointer',
                }}
              >
                {formatLabel(frame, idx)}
              </button>
            );
          })}
        </div>
      ) : <span />}
      {hasLightMatch ? (
        <button
          type="button"
          aria-pressed={showLightMatched}
          onClick={onToggleLightMatch}
          style={{
            minHeight: 34, padding: '4px 12px', borderRadius: 999, fontSize: 14, fontWeight: 600,
            border: `1px solid ${borderColor}`, background: '#fff', color: accentColor, cursor: 'pointer',
          }}
        >
          {showLightMatched ? 'View original' : 'Light-matched'}
        </button>
      ) : null}
    </div>
  );
}
