import React, { forwardRef } from 'react';
import { Search } from 'lucide-react';
import { cn } from './cn';
import { Input } from './Input';

// The one admin search bar: an icon, no placeholder and no visible label
// (phone-first standard, rule 6). A placeholder passed by a caller is dropped.
// Pass a more specific aria-label when a screen has more than one search.
// `mic` is a DictationButton drawn inside the bar (owner 2026-12-21: the mic belongs in the search bar).
export const SearchInput = forwardRef(function SearchInput(
  { className, mic = null, 'aria-label': ariaLabel = 'Search', ...rest },
  ref
) {
  return (
    <span className={cn('ui-search relative block min-w-0', className)}>
      <Search
        aria-hidden
        size={18}
        strokeWidth={1.8}
        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-tertiary"
      />
      <Input
        ref={ref}
        enterKeyHint="search"
        autoComplete="off"
        {...rest}
        type="search"
        aria-label={ariaLabel}
        placeholder={undefined}
        className={cn('!pl-10', mic ? '!pr-12' : '!pr-11')} // the magnifier on the left, a mic on the right
      />
      {mic && <span className="absolute inset-y-0 right-0.5 flex items-center">{mic}</span>}
    </span>
  );
});
