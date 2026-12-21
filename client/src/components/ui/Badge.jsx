import React from 'react';
import { cn } from './cn';
import { useUiDensity } from './UiSurface';

// A tag is a colour dot and a word: no fill, no box (owner 2026-12-20). The
// dot takes the text colour, so every theme recolours both together. `active`
// adds the ring, which runs only while the thing the tag names is happening.
const BASE = 'ui-tag inline-flex items-center gap-1.5 font-medium';

const TONES = {
  neutral: 'text-zinc-700',
  strong: 'text-zinc-900 font-semibold',
  accent: 'text-[var(--waves-ocean)] font-semibold',
  warn: 'text-warn-fg',
  alert: 'text-alert-fg',
};

// `dot` is accepted and ignored: every tag now carries the dot.
export function Badge({ tone = 'neutral', dot: _dot, active = false, density, className, style, children, ...rest }) {
  const resolvedDensity = useUiDensity(density);
  const known = Object.prototype.hasOwnProperty.call(TONES, tone);
  if (!known && import.meta.env.DEV) {
    console.warn(`Badge: unknown tone "${tone}" — rendering neutral`);
  }
  const resolved = known ? tone : 'neutral';
  const hasLegacyFill = Boolean(style?.backgroundColor && style?.color);
  let tagStyle = style;
  let dotStyle;
  if (hasLegacyFill) {
    const { backgroundColor, color: _color, ...otherStyle } = style;
    dotStyle = { color: backgroundColor };
    tagStyle = Object.keys(otherStyle).length > 0 ? otherStyle : undefined;
  }
  return (
    <span
      className={cn(BASE, resolvedDensity === 'legacy' ? 'h-5 text-11 uppercase tracking-label' : 'min-h-6 text-14 leading-normal', TONES[resolved], className)}
      style={tagStyle}
      {...rest}
    >
      <span aria-hidden className={cn('ui-tag-dot', active && 'ui-tag-dot--active')} style={dotStyle} />
      {children}
    </span>
  );
}
