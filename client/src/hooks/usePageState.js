import { useEffect, useState } from 'react';

// State of something the admin frame opens over a page (the bell panel, the codes
// drawer). The frame outlives a page move (Back, an alert tap); this goes back to
// `initial` on one.
export default function usePageState(initial, pathname) {
  const [value, setValue] = useState(initial);
  useEffect(() => { setValue(initial); }, [initial, pathname]);
  return [value, setValue];
}
