// admin-ui-standard: v1
import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import StopSheet from './StopSheet';
import ProtocolMixTable from './ProtocolMixTable';
import TreeShrubFieldGuide from './TreeShrubFieldGuide';
import { splitProtocolStepProduct } from '../../lib/approved-product-generics';
import { isOnJobTab } from '../../lib/visit-product-rates';

function StepText({ text, mutedColor }) {
  const split = splitProtocolStepProduct(text);
  if (!split) return text;
  return <>{split.product}<span style={{ color: mutedColor }}>{split.genericTag}</span>{split.rest}</>;
}

// "Treat the band (1 ft up + 1 ft out)": the action reads first, its measurement or condition on a quieter line below.
const STEP_DETAIL_RE = /^([^()]+?)\s*\(([^()]+)\)$/;
function Step({ text, mutedColor }) {
  const [, action, detail] = splitProtocolStepProduct(text) ? [] : text.match(STEP_DETAIL_RE) || [];
  if (!action) return <StepText text={text} mutedColor={mutedColor} />;
  return <>{action}<span style={{ display: 'block', color: mutedColor }}>{detail.charAt(0).toUpperCase() + detail.slice(1)}</span></>;
}

const headingStyle = { fontSize: 16, fontWeight: 600, margin: '20px 0 4px' };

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

// The card shows what to do on this stop, in one order: notes for the visit, the steps, safety, amounts, then the
// "if needed" work behind a tap. Safety is never folded. The source, program name and goal are in the SOP (`full`);
// amounts are above it on the stop's screen. Only a product with none there keeps its amount and warnings here (`mixRates`).
function ProcedureText({ procedure, D, full = false, products = null, mixRates = [] }) {
  return <>
    {full && <><p style={{ color: D.muted, margin: '0 0 4px' }}>{procedure.source}</p>
    <h3 style={{ fontSize: 18, fontWeight: 500, margin: '0 0 12px' }}>{procedure.name}</h3></>}
    <p style={full ? undefined : { fontWeight: 500, margin: '0 0 4px' }}>{procedure.title}</p>
    {full && procedure.objective && <p style={{ padding: 12, background: D.bg }}>{procedure.objective}</p>}
    {procedure.visitNotes.map((note, i) => <p key={i} style={{ padding: 12, margin: '8px 0', borderRadius: 10, background: D.bg }}>{note}</p>)}
    <StepList steps={procedure.steps} D={D} />
    {procedure.safety?.length > 0 && <>
      <h4 style={headingStyle}>Safety</h4>
      <ul style={{ margin: 0, paddingLeft: 20 }}>{procedure.safety.map((rule, i) => <li key={i} style={{ marginBottom: 8 }}>{rule}</li>)}</ul>
    </>}
    {mixRates.length > 0 && <div style={{ marginTop: 16 }}><ProtocolMixTable mixRates={mixRates} products={products} stacked /></div>}
    {procedure.conditional.length > 0 && (full ? <>
      <h4 style={headingStyle}>If needed</h4>
      <IfNeeded steps={procedure.conditional} D={D} />
    </> : <details className="group" style={{ marginTop: 12, borderTop: `1px solid ${D.border}` }}>
      <summary className="u-focus-ring" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', minHeight: 48, fontWeight: 600, cursor: 'pointer' }}>
        If needed<ChevronDown size={18} aria-hidden="true" className="group-open:rotate-180" />
      </summary>
      <IfNeeded steps={procedure.conditional} D={D} />
    </details>)}
    {full && procedure.notes.length > 0 && <>
      <h4 style={headingStyle}>Protocol notes</h4>
      {procedure.notes.map((note, i) => <p key={i}>{note}</p>)}
    </>}
  </>;
}

function SopSheet({ procedure, onClose, D }) {
  function download() {
    const content = [procedure.name, procedure.source, procedure.title, procedure.objective, ...procedure.visitNotes,
      'Steps', ...procedure.steps.map((step, i) => `${i + 1}. ${step}`),
      ...(procedure.safety?.length ? ['Safety', ...procedure.safety] : []),
      ...(procedure.conditional.length ? ['If needed', ...procedure.conditional] : []),
      ...procedure.notes,
      "Check the stop's screen for current product weather clearance and verified mixing amounts.",
    ].filter(Boolean).join('\n\n');
    const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'waves-service-procedure.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <StopSheet title="Service SOP" onClose={onClose} D={D} footer={<button type="button" onClick={download} style={{ ...D.action, width: '100%' }}>Download text</button>}>
    <p style={{ color: D.muted }}>Check the stop's screen for current product weather clearance and verified mixing amounts.</p>
    <ProcedureText procedure={procedure} D={D} full />
  </StopSheet>;
}

// `action`: the stop's own button beside the first SOP. `reference`: what a technician may want to look up, above the buttons.
export default function VisitProtocol({ card, D, action = null, reference = null }) {
  const [sheet, setSheet] = useState(null);
  const addons = card.protocol.addons;
  const lines = [{ name: addons.length ? card.strip?.program || 'Booked service' : 'Good to know', procedure: card.protocol.procedure, note: card.lineNote }, ...addons];
  const products = Array.isArray(card.products) ? card.products : [];
  const onJobTab = (row) => isOnJobTab(card, row);
  return <div style={{ fontSize: 16, lineHeight: 1.6, color: D.heading, overflowWrap: 'anywhere' }}>
    {lines.map((line, i) => <section key={i} style={{ paddingBottom: 20 }}>
      <h3 style={{ fontSize: 18, fontWeight: 600, margin: '0 0 6px' }}>{line.name}</h3>
      {line.procedure
        ? line.procedure.fieldGuide
          ? <TreeShrubFieldGuide guide={{ ...line.procedure.fieldGuide, mixRates: (line.procedure.fieldGuide.mixRates || []).map((row) => ({ ...row, onJobTab: onJobTab(row) })) }} mode="tech" safetyRules={line.procedure.safetyRules} products={products} />
          : <ProcedureText procedure={line.procedure} D={D} products={products} mixRates={(line.procedure.mixRates || []).filter((row) => !onJobTab(row))} />
        : <p>{line.note || 'No published procedure is available for this booked service.'}</p>}
      {i === 0 && reference}
      <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
        {line.procedure && <button type="button" onClick={() => setSheet(line.procedure)} style={{ ...D.action, flex: 1 }}>SOP</button>}
        {i === 0 && action}
      </div>
    </section>)}
    {sheet && <SopSheet procedure={sheet} D={D} onClose={() => setSheet(null)} />}
  </div>;
}
