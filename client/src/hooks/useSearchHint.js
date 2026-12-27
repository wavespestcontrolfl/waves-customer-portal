import { useState } from 'react';

// An empty search box always says a gray "Search" (owner 2026-12-27).
// `restHint` is a different resting label, for the exceptions in SearchInput.jsx.
export default function useSearchHint({ onFocus, onBlur, restHint }) {
  const [focused, setFocused] = useState(false);
  return {
    placeholder: (!focused && restHint) || 'Search',
    onFocus: (e) => { setFocused(true); onFocus?.(e); },
    onBlur: (e) => { setFocused(false); onBlur?.(e); },
  };
}
