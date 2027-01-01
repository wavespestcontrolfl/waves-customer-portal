// client/src/components/tech/FastCompleteRodentTrappingSheet.jsx
//
// Fast Complete for RODENT TRAPPING visits (owner 2026-12-23), laid out like the
// termite forms it shares its sheet with (FastCompleteTermiteParts.jsx): a note, the
// photos and the trap map. A visit booked with sealing or cleanup
// is not one of these: it records that work on its own fields.
//
// The visit stays a TYPED rodent_trapping completion through the full
// /admin/dispatch/:id/complete, so every server rule still runs. The rodent, signs and
// trap work are read from the note, and its sentences about what was seen and what the
// tech recommends are quoted on the report (which never shows the note itself); each can
// be tapped off. Whether traps were set or checked is worked out, not asked, and the
// tech rates no activity level (owner 2026-12-24). One box counts the Victor traps taken from
// inventory, below zero when some go back (owner 2026-12-24: "do minus on it, -3").
import React, { useContext, useEffect, useId, useRef } from 'react';
import {
  RODENT_TRAPPING_TYPE, countText, countsAsked, countsWithMap, readTrappingNote, trapEntries, readTrappingStopNote, trapVisitFor, trappingFindings, trapsUsedLabel,
  trapsUsedOf, trapsUsedText,
} from '../../lib/rodent-trapping-short-form';
import useTrapMap from '../../hooks/useTrapMap';
import TrapMapCard, { TrapCaptureCard, offersCapture } from './FastCompleteTrapMap';
import useVisitCapture from '../../hooks/useVisitCapture';
import { TermiteSheet, TermiteStopPage, TermiteVisitForm, useTermiteForm } from './FastCompleteTermiteParts';
import { SheetEditedContext } from './FastCompleteHeaderParts';
import { Button, Input } from '../ui';

const PHOTO_SLOTS = [
  { key: 'trapping_traps', label: 'Traps', caption: 'A trap in place', photoType: 'progress', reportCaption: 'Traps' },
  { key: 'trapping_signs', label: 'Signs or way in', caption: 'Droppings, gnawing or a gap', photoType: 'progress', reportCaption: 'What we found' },
];
const SIGNS_SLOT = [PHOTO_SLOTS[1]];
const NO_ANSWERS = { counts: {} };
const trappingContext = (data) => ({ trapsOut: data?.trapsOut === true });

// The first answer Complete still waits for, or ''.
function missingAnswer({ visit, counts, traps, savesMap, onPage }) {
  const { map } = traps;
  // A page's completion is taken with the lead's, so it waits for the traps it names.
  if (onPage && traps.state === 'loading') return 'Loading the traps…';
  if (map.open && savesMap) {
    if (map.retiring) return `Keep or retire trap ${map.retiring.number} first.`;
    return map.unplaced.length ? `Place trap ${map.unplaced[0].number} on the map, or remove it.` : '';
  }
  if (map.open) return 'Save or cancel the trap map first.';
  if (visit !== 'set' || Number(counts.set) > 0) return '';
  if (traps.state === 'loading') return 'Loading the traps…';
  return traps.map.image ? 'Add the traps to the map, or enter how many you set.' : 'How many traps did you set?';
}

// Whether the tech did anything here: what finishes the visit on a stop's sheet. A save clears the map's edits, and one that failed may too.
const workedOn = ({ map, statuses }, counts) => [
  map.open, map.saved, map.error, Object.keys(statuses).length, Object.values(counts).some(Boolean),
].some(Boolean);

// What is worth a second look: never a hold.
function reminderFor({ visit, counts, heard, traps }) {
  return [
    heard.refused && `The report can’t say “${heard.refused}”, so that line is left off. Reword it if the customer should see it.`,
    visit === 'check' && !counts.checked && 'No trap count yet. Add how many you checked.',
  ].find(Boolean);
}

export default function FastCompleteRodentTrappingSheet(props) {
  return <TermiteSheet {...props} kind="rodent_trapping" contextPath="rodent-trapping" contextExtra={trappingContext} serviceLine="rodent" form={TrappingForm} />;
}

/** The same form as a page of a stop's sheet. */
export const TrappingStopPage = (props) => <TermiteStopPage {...props} contextPath="rodent-trapping" contextExtra={trappingContext} form={TrappingForm} />;

function TrappingForm(props) {
  const { service, request, ctx, locked, onMapOpen } = props;
  const state = useTermiteForm({ stop: props.stop, service, initial: NO_ANSWERS, readNote: props.stop || service?.alsoFinish ? readTrappingStopNote : readTrappingNote });
  const slotRef = useRef(() => false);
  const { form, setField, heard } = state;
  const traps = useTrapMap({ serviceId: service?.id, request });
  const trapsUsed = trapsUsedOf(form.counts.used);
  const visit = trapVisitFor({ serviceKey: ctx.visit?.serviceKey, priorTraps: traps.priorTraps, trapsOut: ctx.trapsOut, trapsUsed });
  const counts = countsWithMap(form.counts, visit, traps);
  const entries = trapEntries(visit, traps);
  const usedLabel = trapsUsedLabel(visit, traps);
  const setCount = (key, value) => setField('counts', { ...form.counts, [key]: value });
  const capture = useVisitCapture({
    serviceId: service?.id, request, work: 'trapping', onNote: state.appendNote, onPlaces: traps.map.addFound,
    onSlot: (key, file) => slotRef.current(key, file),
  });
  const savesMap = capture.enabled;
  const Card = savesMap ? TrapCaptureCard : TrapMapCard;
  // Unsaved pins hold Close where the map has its own Save; here Close asks first.
  const edited = useContext(SheetEditedContext);
  const mapEdits = traps.map.count;
  useEffect(() => { if (mapEdits) edited(); }, [mapEdits, edited]);
  const mapOpen = traps.map.open && !savesMap;
  useEffect(() => { onMapOpen(mapOpen); return () => onMapOpen(false); }, [mapOpen, onMapOpen]);
  const record = () => ({
    products: [],
    recommendations: heard.advice,
    // `quoted`: the app copied these from the note, so the server screens them as customer copy.
    structuredFindings: { type: RODENT_TRAPPING_TYPE, values: trappingFindings({ visit, counts, heard }), quoted: ['trap_activity_locations', 'recommendations'] },
    ...(entries.length ? { termiteStations: entries } : {}),
    // A setup's count is on its record, and the server takes that off.
    ...(visit === 'check' && usedLabel && trapsUsed ? { trapsUsed } : {}),
  });

  return (
    <TermiteVisitForm
      {...props}
      placeholder="What did you find?"
      slots={savesMap ? SIGNS_SLOT : PHOTO_SLOTS}
      slotRef={slotRef}
      captureElsewhere={savesMap && offersCapture(traps)}
      saveFirst={savesMap ? { needed: traps.map.open, save: traps.map.save, version: traps.registry, loading: traps.state === 'loading', ready: traps.state === 'ready' } : undefined}
      state={state}
      touched={workedOn(traps, form.counts)}
      missing={missingAnswer({ visit, counts, traps, savesMap, onPage: !!props.stop })}
      reminder={reminderFor({ visit, counts, heard, traps })}
      record={record}
      summary="Rodent trapping"
    >
      <Card capture={capture} traps={traps} marking={visit === 'check'} locked={locked}>
        <TrapCounts items={countsAsked(visit, traps)} counts={form.counts} locked={locked} onChange={(key, value) => setCount(key, countText(value))} />
        {usedLabel && <TrapsUsed label={usedLabel} text={form.counts.used || ''} locked={locked} onChange={(value) => setCount('used', trapsUsedText(value))} />}
      </Card>
    </TermiteVisitForm>
  );
}

function TrapCounts({ items, counts, locked, onChange }) {
  const id = useId();
  if (!items.length) return null;
  return (
    <div className="tech-visit-tile-grid">
      {items.map(({ key, label }) => (
        <div key={key}>
          <label htmlFor={`${id}-${key}`} className="tech-product-editor-label">{label}</label>
          <Input id={`${id}-${key}`} className="tech-visit-control" type="text" inputMode="numeric" disabled={locked} value={counts[key] || ''} onChange={(e) => onChange(key, e.target.value)} />
        </div>
      ))}
    </div>
  );
}

const stockLine = (used) => (used < 0 ? `${-used} back in inventory` : `${used} off inventory`);

// The buttons are how a phone enters a minus: its number pad has none.
function TrapsUsed({ label, text, locked, onChange }) {
  const id = useId();
  const used = trapsUsedOf(text);
  const step = (by) => onChange(String(Math.max(-99, Math.min(99, used + by))));
  return (
    <div>
      <label htmlFor={id} className="tech-product-editor-label">{label}</label>
      <div className="tech-visit-stepper">
        <Button type="button" className="tech-visit-action tech-visit-primary" aria-label="One less trap" disabled={locked} onClick={() => step(-1)}>−</Button>
        <Input id={id} className="tech-visit-control" type="text" inputMode="numeric" placeholder="0" disabled={locked} value={text} onChange={(e) => onChange(e.target.value)} />
        <Button type="button" className="tech-visit-action tech-visit-primary" aria-label="One more trap" disabled={locked} onClick={() => step(1)}>+</Button>
      </div>
      <p className="tech-visit-muted" role="status">{used ? stockLine(used) : ''}</p>
    </div>
  );
}
