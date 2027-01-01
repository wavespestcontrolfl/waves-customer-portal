// client/src/components/tech/ProductList.jsx
//
// The products on every completion sheet (owner 2026-12-24): one line each with its amount. A tap highlights the line and
// opens its amount under it, one at a time; "Didn't use" takes it off the visit, and a tap on one taken off puts it back.
// On a phone the products slide in one row and what a tap opens goes under the row (owner 2026-12-27).
import React, { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import useIsMobile from '../../hooks/useIsMobile';
import { fieldName } from '../../lib/field-names';
import { Button, cn } from '../ui';
import { ProductTileButton } from './FastCompleteParts';

// The row itself: on a phone the products are cards that slide (owner 2026-12-30: free glide).
function SlideShell({ rowRef, count, className, children }) {
  return (
    <div className="tech-product-slider">
      <div ref={rowRef} className={cn('tech-visit-tile-grid tech-visit-tile-grid--1 tech-product-lines tech-product-slides', className)} style={{ '--tech-products': count }}>
        {children}
      </div>
    </div>
  );
}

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

/** How a product looks on a phone's card: its short name and a larger picture. */
export const cardLook = (row) => ({ row: { ...row, name: fieldName(row.name) }, pictureSize: 56 });

const SlidesContext = createContext(false);

/** Whether the lines stand as cards that slide: on a phone. */
export const useSlides = () => useContext(SlidesContext);

/** Which product the fields under the cards are for. On a computer they stand under its own line. */
export function SlideName({ name }) {
  return useSlides() ? <p className="tech-product-editor-label">{fieldName(name)}</p> : null;
}

/**
 * The products of the sheets whose lines stand open (pest, lawn re-service, mosquito, termite, Bora-Care). On a phone each is a card in a row
 * that slides, and what the ones on the visit ask stands under the row. `rows`: `{ productId, active }`, in order. `showId`: the card to
 * bring into view as the row opens.
 */
export function ProductSlides({ rows, showId = null, children }) {
  const phone = useIsMobile();
  const rowRef = useRef(null);
  const known = useRef(null);
  useEffect(() => {
    const on = rows.filter((row) => row.active !== false).map((row) => String(row.productId));
    const [added, ...more] = known.current ? on.filter((id) => !known.current.has(id)) : [showId].filter(Boolean).map(String);
    known.current = new Set(on);
    if (!phone || !added || more.length) return;
    [...rowRef.current.querySelectorAll('[data-product]')].find((card) => card.dataset.product === added)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [rows, showId, phone]);
  if (!rows.length) return null;
  return (
    <SlidesContext.Provider value={phone}>
      <SlideShell rowRef={rowRef} count={rows.length} className="tech-pest-lines">{children}</SlideShell>
    </SlidesContext.Provider>
  );
}

/** What must stay in sight under a product, open or not. On a phone it stands under the row, so it names its product there. */
export function ProductNote({ name, warning = false, children }) {
  const phone = useIsMobile();
  return <p className={warning ? 'tech-visit-warning' : 'tech-visit-muted'} role="status">{phone && `${name}: `}{children}</p>;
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

function ProductLine({ row, look, id, open, locked, detail, notice, suggested, editor, more, onTap, onRemove }) {
  const active = row.active !== false;
  const tileRef = useFocusBack(open);
  // One the technician adds lands at the end of the row: bring it into view.
  useEffect(() => { if (open) tileRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); }, [open]);
  const [showMore, setShowMore] = useState(false);
  useEffect(() => { if (!open) setShowMore(false); }, [open]);
  return (
    <div role="group" aria-label={row.name} className="tech-product-line">
      <ProductTileButton
        tileRef={tileRef} detail={detail} off={!active} {...look} editing={open} disabled={locked}
        ariaProps={{ 'aria-expanded': open, 'aria-controls': open ? id : undefined, 'aria-label': active ? undefined : `${row.name} — ${suggested ? detail : 'not used'}` }}
        onClick={onTap}
      />
      {(active || suggested) && notice}
      {open && (
        <div id={id} className="tech-product-line-editor" data-page-swipe>
          {editor}
          {showMore && more}
          {(onRemove || (more && !showMore)) && (
            <div className="tech-product-line-actions">
              {more && !showMore && <Button type="button" variant="primary" className="tech-visit-action" disabled={locked} onClick={() => setShowMore(true)}>Change amount</Button>}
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
 * limit), for a suggestion not used yet too. `more(row)`: the exact amount and rate, behind "Change amount". `onActive(row, on)`: on or off the visit; without it a line has only its editor's own Remove. `suggested`: lines
 * start off, waiting for a tap, so they are not struck through. A row with `toggles` (an optional extra) comes off with a tap on
 * its open line, so it has no "Didn't use".
 */
export default function ProductList({ rows, locked, openId, onOpen, detail, editor, more = null, notice = null, onActive = null, suggested = false }) {
  const editorId = useId();
  const phone = useIsMobile();
  const isOpen = (row) => row.active !== false && row.productId === openId;
  const tap = (row) => {
    const off = row.toggles && isOpen(row);
    if (row.active === false || off) onActive?.(row, !off);
    onOpen(isOpen(row) ? null : row.productId);
  };
  const lookOf = (row) => (phone ? { ...cardLook(row), added: row.active !== false } : { row, added: !!row.added && row.active !== false });
  if (!rows.length) return null;
  return (
    <SlideShell count={rows.length} className={suggested && 'tech-product-lines--suggested'}>
      {rows.map((row) => (
        <ProductLine
          key={row.productId} row={row} look={lookOf(row)} id={editorId} open={isOpen(row)} locked={locked} suggested={suggested}
          detail={detail(row)} notice={notice?.(row)} editor={isOpen(row) ? editor(row) : null} more={isOpen(row) ? more?.(row) : null} onTap={() => tap(row)}
          onRemove={onActive && !row.added && !row.toggles ? () => { onActive(row, false); onOpen(null); } : null}
        />
      ))}
    </SlideShell>
  );
}
