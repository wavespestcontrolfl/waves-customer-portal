import React, { useLayoutEffect, useRef } from "react";

// Only move this row. Scrolling the page to the selected tab can pull
// a deep-linked record or a focused field behind the phone header.
function revealActiveButton(nav) {
  if (nav.scrollWidth <= nav.clientWidth) return;
  const active = nav.querySelector('[aria-current="page"]');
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
    revealActiveButton(nav);
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => revealActiveButton(nav));
    observer.observe(nav);
    for (const button of nav.children) observer.observe(button);
    return () => observer.disconnect();
  }, [workspace, keys]);

  useLayoutEffect(() => {
    revealActiveButton(navRef.current);
  }, [active]);

  const nav = (
    <nav ref={navRef} aria-label={label} className={className}>
      {children}
    </nav>
  );

  return workspace ? <div className="waves-section-row">{nav}</div> : nav;
}
