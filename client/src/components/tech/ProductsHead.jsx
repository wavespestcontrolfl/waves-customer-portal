// client/src/components/tech/ProductsHead.jsx
//
// The top of every Products section on the completion sheets (owner 2026-12-24): the search bar itself says
// "Products used" and holds the section's buttons (Edit or Done, Hide) and its short note, with no title row above it.
// With no search bar (no catalog loaded, or the product picker is open) the title row carries them instead.
import React, { cloneElement } from 'react';

const TITLE = 'Products used';

export default function ProductsHead({ search, note = null, children = null }) {
  const tools = note || children ? (
    <span className="tech-visit-head-actions">
      {note && <span className="tech-visit-muted tech-product-bar-note">{note}</span>}
      {children}
    </span>
  ) : null;
  if (!search) {
    return (
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">{TITLE}</h3>
        {tools}
      </div>
    );
  }
  return (
    <>
      <h3 className="sr-only">{TITLE}</h3>
      {cloneElement(search, { title: TITLE, tools })}
    </>
  );
}
