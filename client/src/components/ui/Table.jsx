import React, { useEffect, useRef, useState } from 'react';
import { cn } from './cn';
import { useUiDensity } from './UiSurface';

export function Table({ className, containerClassName, overflow = 'auto', layout = 'scroll', children, ...rest }) {
  const containerRef = useRef(null);
  const [scrollable, setScrollable] = useState(false);
  useEffect(() => {
    if (overflow === 'visible') {
      setScrollable(false);
      return undefined;
    }
    const container = containerRef.current;
    const update = () => setScrollable(container.scrollWidth > container.clientWidth + 1);
    update();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(container);
    observer.observe(container.firstElementChild);
    return () => observer.disconnect();
  }, [overflow]);
  // The scrolling box is positioned, so a hidden (sr-only) label or any other absolutely placed child scrolls with
  // the table. Without it such a child escapes the box and makes a phone page wider than the screen.
  return (
    <div
      ref={containerRef}
      className={cn('w-full u-focus-ring', layout === 'records' && 'ui-records-table', overflow === 'visible' ? 'overflow-visible' : 'relative overflow-x-auto', containerClassName)}
      tabIndex={scrollable ? 0 : undefined}
      role={scrollable ? 'region' : undefined}
      aria-label={scrollable ? rest['aria-label'] || 'Scrollable table' : undefined}
      aria-labelledby={scrollable ? rest['aria-labelledby'] : undefined}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || !scrollable || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          event.currentTarget.scrollLeft += event.key === 'ArrowLeft' ? -80 : 80;
        }
      }}
    >
      <table
        className={cn('ui-table w-full border-collapse text-zinc-900', className)}
        {...rest}
      >
        {children}
      </table>
    </div>
  );
}

export function THead({ className, children, ...rest }) {
  return (
    <thead className={cn('bg-transparent', className)} {...rest}>
      {children}
    </thead>
  );
}

export function TBody({ className, children, ...rest }) {
  return <tbody className={className} {...rest}>{children}</tbody>;
}

export function TR({ className, children, ...rest }) {
  return (
    <tr
      className={cn(
        'ui-table-row border-b border-hairline border-zinc-200 hover:bg-zinc-50',
        className
      )}
      {...rest}
    >
      {children}
    </tr>
  );
}

export function TH({ className, children, align = 'left', ...rest }) {
  const density = useUiDensity();
  return (
    <th
      className={cn(
        density === 'legacy' ? 'px-3 py-2 text-11 uppercase tracking-label font-medium' : 'ui-table-heading',
        'text-ink-secondary',
        'border-b border-hairline border-zinc-200',
        align === 'right' && 'text-right',
        align === 'center' && 'text-center',
        align === 'left' && 'text-left',
        className
      )}
      {...rest}
    >
      {children}
    </th>
  );
}

export function TD({ className, children, align = 'left', nums = false, ...rest }) {
  const density = useUiDensity();
  return (
    <td
      className={cn(
        density === 'legacy' ? 'px-3 py-2' : 'ui-table-cell',
        align === 'right' && 'text-right',
        align === 'center' && 'text-center',
        align === 'left' && 'text-left',
        nums && 'u-nums',
        className
      )}
      {...rest}
    >
      {children}
    </td>
  );
}
