// One question group on My Property. Every group starts closed with its saved
// answers in the row, and opening one closes the last (owner pick A,
// 2026-12-26). An address like /?tab=property#pets opens that group.
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import Icon from '../Icon';
import { COLORS as B, FONTS } from '../../theme-brand';
import { PortalHeading } from './PortalHeading';

const MUTED = '#475569';
const hashId = () => (typeof window === 'undefined' ? '' : window.location.hash.slice(1));

const OpenSectionContext = createContext(null);
export function PropertySections({ children }) {
  const [openId, setOpenId] = useState(hashId);
  const value = useMemo(() => ({ openId, setOpenId }), [openId]);
  return <OpenSectionContext.Provider value={value}>{children}</OpenSectionContext.Provider>;
}

// Arriving at /?tab=property#<id> (the lawn report's "Add your weekly inches" button points at #irrigation) brings that
// section into view. The sections mount only after the tab's data has loaded, so the first scroll happens on mount;
// the cards above load a little later (the weekly plan), so one more scroll follows only if the section moved away.
// The portal's header (and on desktop the tab nav) is sticky, so the section stops BELOW them: the margin is the sticky
// chrome's measured height (elements marked data-portal-sticky: their sticky top plus their height) plus a gap, with the
// same 90px fallback the weekly watering plan card uses when nothing can be measured.
const SECTION_SCROLL_GAP = 12;
const SECTION_SCROLL_FALLBACK = 'calc(90px + env(safe-area-inset-top, 0px))';
function stickyChromeHeight() {
  return Math.max(0, ...[...document.querySelectorAll('[data-portal-sticky]')].map((el) => (parseFloat(window.getComputedStyle(el).top) || 0) + el.getBoundingClientRect().height));
}
function useScrollToHashSection(id) {
  useEffect(() => {
    if (!id || hashId() !== id) return undefined;
    const scroll = () => {
      const el = document.getElementById(id);
      if (!el) return 0;
      const chrome = stickyChromeHeight();
      const margin = chrome > 0 ? chrome + SECTION_SCROLL_GAP : 0;
      el.style.scrollMarginTop = margin > 0 ? `${margin}px` : SECTION_SCROLL_FALLBACK;
      el.scrollIntoView?.({ behavior: 'auto', block: 'start' });
      return margin || 90;
    };
    const expected = scroll();
    const timer = setTimeout(() => {
      const top = document.getElementById(id)?.getBoundingClientRect?.().top;
      if (Number.isFinite(top) && Math.abs(top - expected) > 120) scroll();
    }, 700);
    return () => clearTimeout(timer);
  }, [id]);
}

// Opening a group closes the one above it, which would pull the tapped row up
// off the screen. Keep the tapped row where the finger left it.
function keepRowInPlace(row) {
  const before = row.getBoundingClientRect().top;
  requestAnimationFrame(() => {
    const moved = row.getBoundingClientRect().top - before;
    if (moved) window.scrollBy?.(0, moved);
  });
}

export default function PropertySection({ id, title, summary, children }) {
  const { openId, setOpenId } = useContext(OpenSectionContext);
  const open = openId === id;
  // Once opened, the fields stay mounted while closed, so a half-typed answer
  // (one of two Away Watch days) is still there when the group opens again.
  const [visited, setVisited] = useState(open);
  if (open && !visited) setVisited(true);
  useScrollToHashSection(id);
  const toggle = useCallback((event) => {
    keepRowInPlace(event.currentTarget);
    setOpenId(open ? '' : id);
  }, [id, open, setOpenId]);
  return (
    <section id={id} data-glass="card" style={{
      scrollMarginTop: SECTION_SCROLL_FALLBACK, background: B.white, borderRadius: 8, overflow: 'hidden',
      border: '1px solid #E7E2D7', boxShadow: '0 1px 2px rgba(15,23,42,0.04)', position: 'relative',
    }}>
      <button type="button" onClick={toggle} aria-expanded={open} aria-controls={`${id}-fields`} data-glass="soft" style={{
        width: '100%', border: 'none', background: 'rgba(248,252,254,0.72)', padding: '14px 18px', minHeight: 64, cursor: 'pointer',
        display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, textAlign: 'left',
        fontFamily: FONTS.body, position: 'relative',
      }}>
        <span style={{ minWidth: 0 }}>
          <PortalHeading as="span" style={{ display: 'block', fontSize: 18 }}>{title}</PortalHeading>
          {summary && (
            <span style={{
              marginTop: 2, fontSize: 16, color: MUTED, lineHeight: 1.4, overflowWrap: 'anywhere',
              display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
            }}>{summary}</span>
          )}
        </span>
        <Icon name="chevronDown" size={18} strokeWidth={2} style={{ color: MUTED, flexShrink: 0, transform: open ? 'rotate(180deg)' : 'none' }} />
      </button>
      <div id={`${id}-fields`} hidden={!open} style={{ padding: '14px 18px 18px' }}>{visited && children}</div>
    </section>
  );
}
