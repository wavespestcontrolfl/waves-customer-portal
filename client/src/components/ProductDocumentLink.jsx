// admin-ui-standard: v1
// A product's label or safety sheet outside a stop: the same viewer a stop opens (admin/StopDocument.jsx), in the admin theme's colors.
import React, { useState } from 'react';
import { DocumentSheet } from './admin/StopDocument';

const VIEWER = {
  card: 'var(--surface-primary)', border: 'var(--border-default)', input: 'var(--surface-primary)', inputBorder: 'var(--border-strong)',
  text: 'var(--text-primary)', heading: 'var(--text-primary)',
  action: { minHeight: 48, padding: '8px 12px', borderRadius: 10, border: 'none', background: 'var(--waves-gold)', color: 'var(--waves-gold-ink)', fontSize: 14, fontWeight: 500, cursor: 'pointer' },
};

/** `product` is { id, name, labelSections }. `type`: label | sds. It opens at `page` when one is given. */
export function ProductDocument({ product, type, ...sheet }) {
  return <DocumentSheet product={product} type={type} title={`${product.name}: ${type === 'sds' ? 'safety sheet' : 'label'}`} D={VIEWER} {...sheet} />;
}

/** Opens the document over the screen. A product the catalog does not hold, or a `type` it has no file for, is a link to `url`. */
export default function ProductDocumentLink({ product, type, url, page, className, children }) {
  const [open, setOpen] = useState(false);
  if (!product.id || !type) return <a href={url} target="_blank" rel="noopener noreferrer" className={className}>{children}</a>;
  // Safari does not focus a tapped button, and the viewer gives focus back on closing.
  const show = (event) => { event.stopPropagation(); event.currentTarget.focus({ preventScroll: true }); setOpen(true); };
  return <>
    <button type="button" className={className} onClick={show}>{children}</button>
    {open && <ProductDocument product={product} type={type} url={url} page={page} onClose={() => setOpen(false)} />}
  </>;
}
