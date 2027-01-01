// client/src/components/tech/FastCompleteServicePages.jsx
//
// The services of one stop on one Complete service sheet, a page each (owner 2027-01-01): swipe, tap a name or press Next.
// Every page stays loaded, so what was entered on one is there when it is opened again.
import React, { useRef } from 'react';
import PageSwipe, { keysOf } from '../admin/PageSwipe';
import { Tab, TabList, Tabs } from '../ui';

/** `pages`: [{ key, label, body }]. One page alone has no names and nothing to swipe to. */
export default function ServicePages({ pages, open, onOpen, disabled }) {
  const topRef = useRef(null);
  if (pages.length < 2) return pages.map(({ key, body }) => <React.Fragment key={key}>{body}</React.Fragment>);
  const select = (key) => {
    // The next page starts at its top; the note above stays out of the way.
    topRef.current?.scrollIntoView?.({ block: 'start' });
    onOpen(key);
  };
  return (
    <div ref={topRef} className="tech-service-pages">
      <Tabs value={open} onValueChange={select} variant="section" className="tech-service-page-names">
        <TabList aria-label="Services">
          {pages.map(({ key, label }) => <Tab key={key} value={key} disabled={disabled}>{label}</Tab>)}
        </TabList>
      </Tabs>
      <PageSwipe sections={keysOf(pages)} active={open} onSelect={select} disabled={disabled}>
        {pages.map(({ key, label, body }) => <div key={key} role="group" aria-label={label} hidden={key !== open}>{body}</div>)}
      </PageSwipe>
    </div>
  );
}

/** The open page, and the one after it (none on the last). A page that went away opens the first. */
export function pageAt(pages, key) {
  const at = Math.max(0, pages.findIndex((page) => page.key === key));
  return { open: pages[at]?.key, next: pages[at + 1]?.key || null };
}
