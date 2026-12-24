// client/src/components/tech/ProductList.jsx
//
// The products on every completion sheet (owner 2026-12-24): one line each with its amount. A tap highlights the line and
// opens its amount under it, one at a time; "Didn't use" takes it off the visit, and a tap on one taken off puts it back.
import React, { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../ui';
import { ProductTileButton } from './FastCompleteParts';

/** Which line is open. One the technician adds opens itself: its amount is the next thing to enter. */
export function useOpenProduct(rows) {
  const [openId, setOpenId] = useState(null);
  const known = useRef(null);
  useEffect(() => {
    const added = known.current ? rows.filter((row) => row.added && row.active !== false && !known.current.has(row.productId)) : [];
    known.current = new Set(rows.map((row) => row.productId));
    if (added.length === 1) setOpenId(added[0].productId);
  }, [rows]);
  return [openId, setOpenId];
}

// Focus back on the line once what was open under it closes and nothing else took it.
function useFocusBack(open) {
  const tileRef = useRef(null);
  const wasOpen = useRef(open);
  useEffect(() => {
    // A closed button drops its focus to the page, or to the sheet when that holds it.
    if (wasOpen.current && !open && document.activeElement?.contains(tileRef.current)) tileRef.current?.focus();
    wasOpen.current = open;
  }, [open]);
  return tileRef;
}

function ProductLine({ row, id, open, locked, detail, notice, suggested, editor, more, onTap, onRemove }) {
  const active = row.active !== false;
  const tileRef = useFocusBack(open);
  const [showMore, setShowMore] = useState(false);
  useEffect(() => { if (!open) setShowMore(false); }, [open]);
  return (
    <div role="group" aria-label={row.name} className="tech-product-line">
      <ProductTileButton
        tileRef={tileRef} row={row} detail={detail} off={!active} added={!!row.added && active} editing={open} disabled={locked}
        ariaProps={{ 'aria-expanded': open, 'aria-controls': open ? id : undefined, 'aria-label': active ? undefined : `${row.name} — ${suggested ? detail : 'not used'}` }}
        onClick={onTap}
      />
      {active && notice}
      {open && (
        <div id={id} className="tech-product-line-editor">
          {editor}
          {showMore && more}
          {(onRemove || (more && !showMore)) && (
            <div className="tech-product-line-actions">
              {more && !showMore && <Button type="button" variant="ghost" className="tech-visit-action" disabled={locked} onClick={() => setShowMore(true)}>Different mix</Button>}
              {onRemove && <Button type="button" variant="ghost" className="tech-visit-action" disabled={locked} onClick={onRemove}>Didn’t use</Button>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * `detail(row)`: the line's right side. `editor(row)`: its amount fields. `notice(row)`: what must stay in sight (a label
 * limit). `more(row)`: the exact amount and rate, behind "Different mix". `onActive(row, on)`: on or off the visit; without it a line has only its editor's own Remove. `suggested`: lines
 * start off, waiting for a tap, so they are not struck through. A row with `toggles` (an optional extra) comes off with a tap on
 * its open line, so it has no "Didn't use".
 */
export default function ProductList({ rows, locked, openId, onOpen, detail, editor, more = null, notice = null, onActive = null, suggested = false, footer = null }) {
  const editorId = useId();
  const isOpen = (row) => row.active !== false && row.productId === openId;
  const tap = (row) => {
    const off = row.toggles && isOpen(row);
    if (row.active === false || off) onActive?.(row, !off);
    onOpen(isOpen(row) ? null : row.productId);
  };
  if (!rows.length && !footer) return null;
  return (
    <div className={`tech-visit-tile-grid tech-visit-tile-grid--1 tech-product-lines${suggested ? ' tech-product-lines--suggested' : ''}`}>
      {rows.map((row) => (
        <ProductLine
          key={row.productId} row={row} id={editorId} open={isOpen(row)} locked={locked} suggested={suggested}
          detail={detail(row)} notice={notice?.(row)} editor={isOpen(row) ? editor(row) : null} more={isOpen(row) ? more?.(row) : null} onTap={() => tap(row)}
          onRemove={onActive && !row.added && !row.toggles ? () => { onActive(row, false); onOpen(null); } : null}
        />
      ))}
      {footer}
    </div>
  );
}
