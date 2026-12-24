import { useState } from 'react';

// A search box at rest shows only the Waves face. The gray "Search" comes up
// once the box is tapped (owner 2026-12-22). `restHint` is a resting label, for the exceptions in SearchInput.jsx.
export default function useSearchHint({ onFocus, onBlur, restHint }) {
  const [focused, setFocused] = useState(false);
  return {
    placeholder: focused ? 'Search' : restHint || undefined,
    onFocus: (e) => { setFocused(true); onFocus?.(e); },
    onBlur: (e) => { setFocused(false); onBlur?.(e); },
  };
}
