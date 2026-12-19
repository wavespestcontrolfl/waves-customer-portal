import React, { useLayoutEffect, useRef, useState } from "react";
import { List } from "lucide-react";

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

export default function AdminSectionNav({ active, items, onChange, label, className, children, workspace, hideSectionPicker }) {
  const navRef = useRef(null);
  const [showPicker, setShowPicker] = useState(false);
  const keys = JSON.stringify(items.map(item => item.key));

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!workspace) return undefined;
    const row = nav.parentElement;
    const sync = () => {
      // Compare with the full row so the picker cannot keep itself visible.
      const borders = Math.max(0, nav.offsetWidth - nav.clientWidth);
      setShowPicker(row.clientWidth > 0 && nav.scrollWidth > row.clientWidth - borders + 1);
      revealActiveButton(nav);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(sync);
    observer.observe(row);
    observer.observe(nav);
    for (const button of nav.children) observer.observe(button);
    return () => observer.disconnect();
  }, [workspace, keys]);

  useLayoutEffect(() => {
    revealActiveButton(navRef.current);
  }, [active, showPicker]);

  const nav = (
    <nav ref={navRef} aria-label={label} className={className}>
      {children}
    </nav>
  );

  if (!workspace) return nav;

  const activeIndex = items.findIndex((item) => item.key === active);

  const handleSelectChange = (event) => {
    const item = items[event.target.value];
    if (item) onChange?.(item.key);
  };

  return (
    <div className="waves-section-row">
      {nav}
      {!hideSectionPicker && showPicker && (
        <label className="waves-section-picker">
          <List size={18} strokeWidth={1.8} aria-hidden="true" />
          <select
            aria-label={`Choose ${label}`}
            value={activeIndex >= 0 ? String(activeIndex) : ""}
            onChange={handleSelectChange}
          >
            {activeIndex < 0 && <option value="" disabled hidden />}
            {items.map((item, index) => (
              <option key={String(item.key)} value={String(index)}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
