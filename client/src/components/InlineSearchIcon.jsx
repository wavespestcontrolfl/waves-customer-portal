import { Search } from 'lucide-react';

// The magnifying glass for search boxes on inline-styled screens, which cannot
// use the `SearchInput` primitive. Put it in a `position: relative` wrapper and
// give the input `paddingLeft: 40`; no placeholder, name the box by aria-label.
export function InlineSearchIcon() {
  return (
    <Search
      aria-hidden
      size={18}
      strokeWidth={1.8}
      style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', opacity: 0.6 }}
    />
  );
}
