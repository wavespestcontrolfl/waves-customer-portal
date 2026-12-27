import React, { forwardRef } from 'react';
import { cn } from './cn';
import { Input } from './Input';
import { WavesFace } from '../WavesIcons';
import useSearchHint from '../../hooks/useSearchHint';

// The one admin search bar: only the Waves face at rest, and a gray "Search" once
// tapped (phone-first standard, rule 6). A placeholder passed by a caller is dropped.
// `restHint` is for four exceptions (owner 2026-12-24 and 2026-12-27): the completion sheets' bars say their section's title at rest,
// the Messages texts search says "Search texts", and the Schedule and Referrals promoters searches say "Search".
// The right padding keeps typed text clear of the mic FocusedBoxMic draws inside the bar.
// Pass a more specific aria-label when a screen has more than one search.
export const SearchInput = forwardRef(function SearchInput(
  { className, 'aria-label': ariaLabel = 'Search', restHint, ...rest },
  ref
) {
  const hint = useSearchHint({ ...rest, restHint });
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
        {...hint}
        className="!pl-10 !pr-11"
      />
    </span>
  );
});
