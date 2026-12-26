// Visit reminders and "who else gets updates" live one tap below the visits:
// two rows on the Visits page, each opening its own screen.
import { useEffect, useRef } from 'react';
import Icon from '../Icon';
import { COLORS as B, FONTS } from '../../theme-brand';
import { PortalHeading } from './PortalHeading';
import { PortalRow } from './PortalRow';

const TITLES = { reminders: 'Visit reminders', contacts: 'Who else gets updates' };
const COPY_ERROR = 'This could not be loaded.';

// What the Visits page may show of these settings. `view` is the open screen,
// `showing` the same once its settings are here to edit.
export function visitSettingsState({ view, hidden, prefs, prefsError, propertyPrefs, propertyPrefsError }) {
  const open = !hidden && Object.hasOwn(TITLES, view || '') ? view : null;
  const ready = { reminders: !!prefs, contacts: propertyPrefs.length > 0 };
  const failed = { reminders: prefsError, contacts: propertyPrefsError };
  return { hidden, view: open, showing: open && ready[open] ? open : null, ready, failed, propertyPrefs };
}

export function VisitSettingsRows({ state, eachProperty, maxContacts, notices, onOpen, onRetry, cardStyle }) {
  const { hidden, ready, failed, propertyPrefs } = state;
  const views = Object.keys(TITLES).filter((view) => ready[view] || failed[view]);
  if (hidden || !views.length) return null;
  // Saved properties on one profile repeat that profile's contacts.
  const lists = new Map(propertyPrefs.map((p) => [p.contactsShared ? p.customerId : p, p.serviceContacts || []]));
  const count = [...lists.values()].flat().length;
  const rows = {
    reminders: { sub: 'Bookings, day-before, on the way, arrival' },
    contacts: {
      sub: eachProperty || propertyPrefs.length > 1
        ? 'Alerts and contacts for each property'
        : `Add up to ${maxContacts} people, such as a spouse, tenant or property manager`,
      value: count ? `${count} added` : 'None',
    },
  };
  return (
    <section data-glass="card" style={{ ...cardStyle, padding: '6px 18px' }}>
      {ready.reminders && notices}
      {views.map((view, index) => (
        <div key={view} role={failed[view] ? 'alert' : undefined}>
          <PortalRow first={index === 0} label={TITLES[view]} {...rows[view]}
            {...(failed[view] ? { sub: COPY_ERROR, value: 'Try again' } : {})}
            onClick={failed[view] ? onRetry : () => onOpen(view)} />
        </div>
      ))}
    </section>
  );
}

// The way out of a settings screen. The Visits page renders it, so it stays
// while the visits below are loading, offline or failed.
export function VisitSettingsBar({ view, onBack }) {
  const backRef = useRef(null);
  useEffect(() => {
    backRef.current?.focus({ preventScroll: true });
    window.scrollTo?.(0, 0);
  }, [view]);
  return (
    <div>
      <button ref={backRef} type="button" onClick={onBack} className="waves-focus-ring" style={{
        display: 'inline-flex', alignItems: 'center', gap: 4, minHeight: 44, padding: '0 10px 0 0', border: 'none', background: 'none',
        color: B.glassNavy, fontFamily: FONTS.body, fontSize: 16, fontWeight: 600, cursor: 'pointer',
      }}>
        <Icon name="chevronRight" size={18} strokeWidth={2} style={{ transform: 'rotate(180deg)' }} />Visits
      </button>
      <PortalHeading as="h1" style={{ fontSize: 28, lineHeight: 1.1 }}>{TITLES[view]}</PortalHeading>
    </div>
  );
}

// A settings screen opened before its settings arrive, or after they fail.
export function VisitSettingsWaiting({ state, cardStyle, onRetry }) {
  if (!state.view || state.showing) return null;
  const error = state.failed[state.view];
  return (
    <section data-glass="card" role={error ? 'alert' : 'status'} style={{ ...cardStyle, padding: '6px 18px' }}>
      {error
        ? <PortalRow first label={COPY_ERROR} value="Try again" onClick={onRetry} />
        : <div style={{ padding: '12px 0', fontSize: 16, color: B.glassNavy }}>Loading…</div>}
    </section>
  );
}
