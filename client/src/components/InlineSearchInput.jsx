import { forwardRef } from 'react';
import { WavesFace } from './WavesIcons';
import useSearchHint from '../hooks/useSearchHint';

// The search box for inline-styled screens, which cannot use the `SearchInput`
// primitive: only the Waves face at rest, a gray "Search" once tapped, named by aria-label.
// A caller's own words ("Loading…") stay on screen.
// Its right padding keeps typed text clear of the mic FocusedBoxMic draws inside the bar.
// `icon={false}` drops the face for a state where the box is not a search.
export const InlineSearchInput = forwardRef(function InlineSearchInput({ wrapStyle, style, icon = true, ...rest }, ref) {
  const hint = useSearchHint(rest);
  return (
    <span style={{ position: 'relative', display: 'block', ...wrapStyle }}>
      {icon && (
        <WavesFace
          style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', opacity: 0.6 }}
        />
      )}
      <input ref={ref} data-search-bar={icon ? "true" : undefined} {...rest} {...(icon ? hint : null)} placeholder={rest.placeholder || (icon ? hint.placeholder : undefined)} style={{ ...style, ...(icon ? { paddingLeft: 40, paddingRight: 44 } : null) }} />
    </span>
  );
});
