import React, { useLayoutEffect, useRef } from "react";

// Only move this row. Scrolling the page to the selected tab can pull
// a deep-linked record or a focused field behind the phone header.
export function revealRowButton(nav, button) {
  if (nav.scrollWidth <= nav.clientWidth) return;
  const active = button ?? nav.querySelector('[aria-current="page"]');
  if (!active) return;
  const bounds = nav.getBoundingClientRect();
  const item = active.getBoundingClientRect();
  if (item.left < bounds.left) nav.scrollLeft += item.left - bounds.left;
  else if (item.right > bounds.right) nav.scrollLeft += item.right - bounds.right;
}

export default function AdminSectionNav({ active, items, label, className, children, workspace }) {
  const navRef = useRef(null);
  const keys = JSON.stringify(items.map(item => item.key));

  // Sections that do not fit scroll sideways inside this row; keep the
  // selected one in view when the row or its buttons resize.
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!workspace) return undefined;
    revealRowButton(nav);
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => revealRowButton(nav));
    observer.observe(nav);
    for (const button of nav.children) observer.observe(button);
    return () => observer.disconnect();
  }, [workspace, keys]);

  useLayoutEffect(() => {
    revealRowButton(navRef.current);
  }, [active]);

  const nav = (
    <nav ref={navRef} aria-label={label} className={className}>
      {children}
    </nav>
  );

  return workspace ? <div className="waves-section-row">{nav}</div> : nav;
}
