// admin-ui-standard: v1
import React from 'react';
import { ChevronDown } from 'lucide-react';
import ProtocolMixTable from './ProtocolMixTable';
import TreeShrubFieldGuide from './TreeShrubFieldGuide';
import { useProductWarnings } from '../ProductWarnings';
import { VisitRatesContext } from './useVisitRate';
import SheetRows from '../protocols/SheetRows';
import StepCard, { stepCardKey } from '../protocols/StepCard';
import { OVER_VISIT } from './VisitDiagnose';
import { UiSurface } from '../ui';
import { splitProtocolStepProduct } from '../../lib/approved-product-generics';
import { isOnJobTab } from '../../lib/visit-product-rates';

function StepText({ text, mutedColor }) {
  const split = splitProtocolStepProduct(text);
  if (!split) return text;
  return <>{split.name}<span style={{ color: mutedColor }}>{split.tag}</span>{split.rest}</>;
}

// "Treat the band (1 ft up + 1 ft out)": the action reads first, its measurement or condition on a quieter line below.
const STEP_DETAIL_RE = /^([^()]+?)\s*\(([^()]+)\)$/;
function Step({ text, mutedColor }) {
  const [, action, detail] = splitProtocolStepProduct(text) ? [] : text.match(STEP_DETAIL_RE) || [];
  if (!action) return <StepText text={text} mutedColor={mutedColor} />;
  return <>{action}<span style={{ display: 'block', color: mutedColor }}>{detail.charAt(0).toUpperCase() + detail.slice(1)}</span></>;
}

const headingStyle = { fontSize: 18, fontWeight: 600, margin: '18px 0 6px' };

function StepList({ steps, D }) {
  return <ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
    {steps.map((step, i) => <li key={i} style={{ display: 'grid', gridTemplateColumns: '24px minmax(0, 1fr)', gap: 8, padding: '10px 0', borderTop: i ? `1px solid ${D.border}` : 'none' }}>
      <span aria-hidden="true" style={{ fontWeight: 600, color: D.muted }}>{i + 1}</span>
      <div><Step text={step} mutedColor={D.muted} /></div>
    </li>)}
  </ol>;
}

function IfNeeded({ steps, D }) {
  return <ul style={{ margin: 0, paddingLeft: 20 }}>{steps.map((step, i) => <li key={i} style={{ marginBottom: 8 }}><Step text={step} mutedColor={D.muted} /></li>)}</ul>;
}

const cardStyle = (D) => ({ border: `1px solid ${D.border}`, borderRadius: 14, overflow: 'hidden', background: D.card });

function Part({ title, count = null, open = false, first = false, D, children }) {
  return <details open={open} className="group/part" style={{ padding: '2px 14px', borderTop: first ? 'none' : `1px solid ${D.border}` }}>
    <summary className="u-focus-ring" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 48, fontWeight: 500, cursor: 'pointer', listStyle: 'none' }}>
      <span style={{ marginRight: 'auto' }}>{title}</span>
      {count && <span style={{ fontSize: 14, fontWeight: 400, color: D.muted }}>{count}</span>}
      <ChevronDown size={18} aria-hidden="true" className="group-open/part:rotate-180" />
    </summary>
    <div style={{ paddingBottom: 12 }}>{children}</div>
  </details>;
}

// The step card of a service that has one, in place of its written steps. The lawn card keeps the notes for the visit under it.
function CardSteps({ procedure, products, lawnGrass }) {
  return <UiSurface density="comfortable" className="space-y-5">
    <StepCard of={procedure} note={procedure.rotationNote} products={products} grass={lawnGrass?.grassLabel} lawnSqft={lawnGrass?.lawnSqft} layer={OVER_VISIT} />
    {procedure.lawn && <SheetRows title="Notes" lines={[...procedure.visitNotes.filter((note) => !note.startsWith(FERTILIZER)), ...procedure.notes]} />}
  </UiSurface>;
}

// What to do on this stop, in place: the notes for the visit and the steps stand open; the "if needed" work and the protocol's notes
// open with a tap. Amounts are above, with their product. Only a product with none there keeps its amount and warnings here (`mixRates`).
function Steps({ procedure, products, lawnGrass, onJobTab, D }) {
  if (stepCardKey(procedure)) return <CardSteps procedure={procedure} products={products} lawnGrass={lawnGrass} />;
  const guide = procedure.fieldGuide;
  const mixRates = guide ? [] : (procedure.mixRates || []).filter((row) => !onJobTab(row));
  return <div style={cardStyle(D)}>
    {guide && <Part title="This month" open first D={D}>
      <TreeShrubFieldGuide guide={{ ...guide, mixRates: (guide.mixRates || []).map((row) => ({ ...row, onJobTab: onJobTab(row) })) }} mode="tech" products={products} />
    </Part>}
    <Part title={guide ? 'All steps' : procedure.name} open={!guide} first={!guide} D={D}>
      {procedure.title && <p style={{ margin: '0 0 8px', fontSize: 14, color: D.muted }}>{procedure.title}</p>}
      {procedure.objective && <p style={{ margin: '0 0 8px' }}>{procedure.objective}</p>}
      {procedure.visitNotes.filter((note) => !note.startsWith(FERTILIZER)).map((note, i) => <p key={i} style={{ margin: '0 0 8px' }}>{note}</p>)}
      <StepList steps={procedure.steps} D={D} />
      {mixRates.length > 0 && <div style={{ marginTop: 16 }}><ProtocolMixTable mixRates={mixRates} products={products} stacked /></div>}
    </Part>
    {procedure.conditional.length > 0 && <Part title="If needed" count={procedure.conditional.length} D={D}><IfNeeded steps={procedure.conditional} D={D} /></Part>}
    {procedure.notes.length > 0 && <Part title="Protocol notes" count={procedure.notes.length} D={D}>{procedure.notes.map((note, i) => <p key={i} style={{ margin: '0 0 8px' }}>{note}</p>)}</Part>}
  </div>;
}

// With product warnings off, a procedure without its note of what went down here too recently.
const withoutRotation = (procedure) => (procedure?.rotationNote ? { ...procedure, rotationNote: null, safety: procedure.safety.filter((rule) => rule !== procedure.rotationNote) } : procedure);

const FERTILIZER = 'Fertilizer safety: ';
// Every service's safety lines, each once. A step card has its own, on the step they belong to, but the lawn's.
const safetyLines = (procedures) => [...new Set(procedures.filter((procedure) => procedure?.lawn || !stepCardKey(procedure)).flatMap((procedure) => [
  ...(procedure?.fieldGuide?.dont || []), ...(procedure?.safetyRules || []), ...(procedure?.safety || []),
  ...(procedure?.visitNotes || []).filter((note) => note.startsWith(FERTILIZER)).flatMap((note) => note.slice(FERTILIZER.length).split(/(?<=\.) (?=[A-Z])/)),
]))];

// Safety, then the steps, both on the stop itself (owner 2026-12-27). `action`: the stop's own buttons. `reference`: what a technician may want to look up.
export default function VisitProtocol({ card, D, action = null, reference = null }) {
  const addons = card.protocol.addons;
  const shown = useProductWarnings();
  const lines = [{ name: addons.length ? card.strip?.program || 'Booked service' : 'Good to know', procedure: card.protocol.procedure, note: card.lineNote }, ...addons].map((line) => (shown ? line : { ...line, procedure: withoutRotation(line.procedure) }));
  const products = Array.isArray(card.products) ? card.products : [];
  const onJobTab = (row) => isOnJobTab(card, row);
  const safety = safetyLines(lines.map((line) => line.procedure));
  return <div style={{ fontSize: 16, lineHeight: 1.5, color: D.heading, overflowWrap: 'anywhere' }}>
    {safety.length > 0 && <section aria-label="Safety">
      <h3 style={headingStyle}>Safety</h3>
      <ul style={{ margin: 0, paddingLeft: 20, fontSize: 14 }}>{safety.map((rule) => <li key={rule} style={{ marginBottom: 6 }}>{rule}</li>)}</ul>
    </section>}
    {lines.map((line, i) => <section key={i} aria-label={addons.length ? `Steps: ${line.name}` : 'Steps'} style={{ paddingBottom: 18 }}>
      {(line.procedure || addons.length > 0) && <h3 style={headingStyle}>{addons.length ? line.name : 'Steps'}</h3>}
      {line.procedure ? <VisitRatesContext.Provider value={card.serviceId}><Steps procedure={line.procedure} products={products} lawnGrass={card.lawnGrass} onJobTab={onJobTab} D={D} /></VisitRatesContext.Provider> : line.note && <p>{line.note}</p>}
      {i === lines.length - 1 && reference}
    </section>)}
    {action && <div className="u-scroll-strip" style={{ display: 'flex', gap: 8, marginBottom: 18 }}>{action}</div>}
  </div>;
}
