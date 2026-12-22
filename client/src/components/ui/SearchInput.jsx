import React, { forwardRef } from 'react';
import { cn } from './cn';
import { Input } from './Input';
import { WavesFace } from '../WavesIcons';

// The one admin search bar: the Waves face, no placeholder and no visible label
// (phone-first standard, rule 6). A placeholder passed by a caller is dropped.
// The right padding keeps typed text clear of the mic FocusedBoxMic draws inside the bar.
// Pass a more specific aria-label when a screen has more than one search.
export const SearchInput = forwardRef(function SearchInput(
  { className, 'aria-label': ariaLabel = 'Search', ...rest },
  ref
) {
  return (
    <span className={cn('ui-search relative block min-w-0', className)}>
      <WavesFace className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-tertiary" />
      <Input
        ref={ref}
        enterKeyHint="search"
        autoComplete="off"
        {...rest}
        type="search"
        aria-label={ariaLabel}
        placeholder={undefined}
        className="!pl-10 !pr-11"
      />
    </span>
  );
});
