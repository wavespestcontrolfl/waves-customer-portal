import { forwardRef } from 'react';
import { SearchInput } from '../ui/SearchInput';

// Keep iOS QuickType and autocorrect from covering or changing appointment lookups.
export const AppointmentSearchInput = forwardRef(function AppointmentSearchInput(props, ref) {
  return (
    <SearchInput
      ref={ref}
      density="touch"
      autoCorrect="off"
      autoCapitalize="none"
      spellCheck={false}
      inputMode="search"
      {...props}
    />
  );
});
