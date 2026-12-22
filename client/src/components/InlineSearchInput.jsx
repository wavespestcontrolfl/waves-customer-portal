import { forwardRef } from 'react';
import { Search } from 'lucide-react';

// The search box for inline-styled screens, which cannot use the `SearchInput`
// primitive: a magnifying glass, no placeholder, named by aria-label.
// Its right padding keeps typed text clear of the mic FocusedBoxMic draws inside the bar.
// `icon={false}` drops the glass for a state where the box is not a search.
export const InlineSearchInput = forwardRef(function InlineSearchInput({ wrapStyle, style, icon = true, ...rest }, ref) {
  return (
    <span style={{ position: 'relative', display: 'block', ...wrapStyle }}>
      {icon && (
        <Search
          aria-hidden
          size={18}
          strokeWidth={1.8}
          style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', opacity: 0.6 }}
        />
      )}
      <input ref={ref} data-search-bar={icon ? "true" : undefined} {...rest} style={{ ...style, ...(icon ? { paddingLeft: 40, paddingRight: 40 } : null) }} />
    </span>
  );
});
