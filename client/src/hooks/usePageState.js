import { useState } from 'react';

// State of something the admin frame opens over a page (the bell panel, the codes
// drawer). The frame outlives a page move (Back, an alert tap); this goes back to
// `initial` on one. It resets while rendering the new page, not in an effect: an
// effect also ran after the first paint and dropped a tap that came before it.
export default function usePageState(initial, pathname) {
  const [value, setValue] = useState(initial);
  const [page, setPage] = useState(pathname);
  if (page !== pathname) {
    setPage(pathname);
    setValue(initial);
  }
  return [value, setValue];
}
