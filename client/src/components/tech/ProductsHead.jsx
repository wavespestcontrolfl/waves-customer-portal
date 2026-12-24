// client/src/components/tech/ProductsHead.jsx
//
// The top of every Products section on the completion sheets (owner 2026-12-24): the search bar itself says
// "Products", with no title row above it. A termite pretreatment keeps its own Edit and Hide buttons (`children`).
// With no search bar (no catalog loaded, or the product picker is open) the title row carries them instead.
import React, { cloneElement } from 'react';

const TITLE = 'Products';

export default function ProductsHead({ search, children = null }) {
  const tools = children ? (
    <span className="tech-visit-head-actions">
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
