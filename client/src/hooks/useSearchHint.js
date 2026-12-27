import { useState } from 'react';

// An empty search box says a gray "Search", tapped or not (owner 2026-12-27).
// `restHint` is another resting label, for the exceptions in SearchInput.jsx.
export default function useSearchHint({ onFocus, onBlur, restHint = 'Search' }) {
  const [focused, setFocused] = useState(false);
  return {
    placeholder: focused ? 'Search' : restHint,
    onFocus: (e) => { setFocused(true); onFocus?.(e); },
    onBlur: (e) => { setFocused(false); onBlur?.(e); },
  };
}
