// client/src/components/tech/SlideRow.jsx
//
// A row of choices on one line that swipes sideways, never a second line (owner 2026-12-23). The picked choice is in view when it
// opens, and when the pick changes from elsewhere on the sheet.
import React, { useLayoutEffect, useRef } from 'react';
import { cn } from '../ui';

export default function SlideRow({ className, children, ...rest }) {
  const ref = useRef(null);
  const seen = useRef(null);
  useLayoutEffect(() => {
    const row = ref.current;
    const picked = row.querySelector('[aria-pressed="true"], .tech-gallons-planned');
    if (!picked || picked === seen.current) return;
    seen.current = picked;
    // The row's own scrollLeft: scrollIntoView would move the sheet too.
    const [item, bounds] = [picked.getBoundingClientRect(), row.getBoundingClientRect()];
    if (item.left < bounds.left || item.right > bounds.right) row.scrollLeft += item.left - bounds.left - 16;
  });
  return <div ref={ref} className={cn('tech-slide-row u-scroll-strip', className)} {...rest}>{children}</div>;
}
