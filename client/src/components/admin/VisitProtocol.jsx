// admin-ui-standard: v1
import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown } from 'lucide-react';
import { useAdminPortalShellClass, useFieldPortalClass } from '../tech/fieldPortal';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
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
// amounts are on the Job tab. Only a product the Job tab does not have keeps its amount and warnings here (`mixRates`).
function ProcedureText({ procedure, D, full = false, products = null, mixRates = [] }) {
  return <>
    {full && <><p style={{ color: D.muted, margin: '0 0 4px' }}>{procedure.source}</p>
    <h3 style={{ fontSize: 18, fontWeight: 500, margin: '0 0 12px' }}>{procedure.name}</h3></>}
    <p style={full ? undefined : { fontSize: 18, fontWeight: 600, margin: '0 0 4px' }}>{procedure.title}</p>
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
  const panelRef = useModalFocus(true, onClose);
  useLockBodyScroll();
  const adminClass = useAdminPortalShellClass();
  const fieldClass = useFieldPortalClass();
  function download() {
    const content = [procedure.name, procedure.source, procedure.title, procedure.objective, ...procedure.visitNotes,
      'Steps', ...procedure.steps.map((step, i) => `${i + 1}. ${step}`),
      ...(procedure.safety?.length ? ['Safety', ...procedure.safety] : []),
      ...(procedure.conditional.length ? ['If needed', ...procedure.conditional] : []),
      ...procedure.notes,
      'Check the Job Card for current product weather clearance and verified mixing amounts.',
    ].filter(Boolean).join('\n\n');
    const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'waves-service-procedure.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return createPortal(<div className={adminClass || fieldClass} style={{ position: 'fixed', inset: 0, zIndex: 1100, background: 'rgba(24,24,27,0.35)' }}>
    <section ref={panelRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Service SOP"
      style={{ position: 'absolute', right: 0, top: 0, height: '100%', width: '100%', maxWidth: 600, background: D.card, color: D.heading, display: 'flex', flexDirection: 'column', outline: 'none', boxSizing: 'border-box', fontSize: 14, lineHeight: 1.6 }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'calc(16px + env(safe-area-inset-top, 0px)) 20px 16px', borderBottom: `1px solid ${D.border}` }}>
        <h2 style={{ fontSize: 18, fontWeight: 500, margin: 0 }}>Service SOP</h2>
        <button type="button" onClick={onClose} style={{ minHeight: 48, padding: '8px 12px', border: 'none', background: 'transparent', color: D.heading, cursor: 'pointer' }}>Close</button>
      </header>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 20, overflowWrap: 'anywhere' }}>
        <p style={{ color: D.muted }}>Check the Job Card for current product weather clearance and verified mixing amounts.</p>
        <ProcedureText procedure={procedure} D={D} full />
      </div>
      <footer style={{ padding: '12px 20px calc(12px + env(safe-area-inset-bottom, 0px))', borderTop: `1px solid ${D.border}` }}>
        <button type="button" onClick={download} style={{ ...D.action, width: '100%' }}>Download text</button>
      </footer>
    </section>
  </div>, document.body);
}

const GLANCE_PROGRAMS = new Set([
  'st_augustine', 'tree_shrub', 'pest', 'rodent', 'mosquito', 'palm_injection',
  'cockroach', 'flea', 'bed_bug', 'bee_wasp', 'termite', 'mosquito_misting',
]);

export function protocolCardHref(
  procedure,
  pathname = typeof window !== 'undefined' ? window.location.pathname : '',
  search = typeof window !== 'undefined' ? window.location.search : '',
  serviceKey = null,
) {
  if (!procedure) return null;
  const key = procedure.programKey;
  if (!serviceKey && !GLANCE_PROGRAMS.has(key)) return null;
  const params = new URLSearchParams();
  const inToday = /^\/admin\/today(?:\/|$)/.test(pathname);
  if (inToday) {
    const selectedVisit = new URLSearchParams(search).get('visit');
    if (selectedVisit) params.set('visit', selectedVisit);
  } else {
    params.set('tab', 'protocols');
  }
  if (serviceKey) params.set('serviceKey', serviceKey);
  else params.set('program', key);
  if (procedure.visitMonth) params.set('month', String(procedure.visitMonth));
  else if (procedure.visitNumber != null) params.set('card', String(procedure.visitNumber));
  return `${inToday ? '/admin/today/reference' : '/admin/dispatch'}?${params.toString()}`;
}

export default function VisitProtocol({ card, D }) {
  const [sheet, setSheet] = useState(null);
  const lines = [{ name: card.strip?.program || 'Booked service', procedure: card.protocol.procedure, serviceKey: card.protocol.serviceKey, note: card.lineNote }, ...card.protocol.addons];
  const products = Array.isArray(card.products) ? card.products : [];
  const onJobTab = (row) => isOnJobTab(card, row);
  return <div style={{ fontSize: 16, lineHeight: 1.6, color: D.heading, overflowWrap: 'anywhere' }}>
    {card.planBlocks.length > 0 && <div role="alert" style={{ color: D.red, padding: '12px 0' }}>
      <p>Check these warnings before application.</p>
      {card.planBlocks.map((block, i) => <p key={i}>{block.message}</p>)}
    </div>}
    {lines.map((line, i) => {
      const cardHref = line.procedure && protocolCardHref(line.procedure, undefined, undefined, line.serviceKey);
      return <section key={i} style={{ borderBottom: `1px solid ${D.border}`, padding: '20px 0' }}>
        <p style={{ color: D.muted }}>{line.name}</p>
        {line.procedure ? <>
          {line.procedure.fieldGuide
            ? <TreeShrubFieldGuide guide={{ ...line.procedure.fieldGuide, mixRates: (line.procedure.fieldGuide.mixRates || []).map((row) => ({ ...row, onJobTab: onJobTab(row) })) }} mode="tech" safetyRules={line.procedure.safetyRules} products={products} />
            : <ProcedureText procedure={line.procedure} D={D} products={products} mixRates={(line.procedure.mixRates || []).filter((row) => !onJobTab(row))} />}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
            {cardHref && (
              <a href={cardHref} style={{ ...D.action, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 1, textAlign: 'center', textDecoration: 'none' }}>
                {line.serviceKey ? 'Open service SOP' : 'Open protocol card'}
              </a>
            )}
            <button type="button" onClick={() => setSheet(line.procedure)} style={{ ...D.action, flex: 1 }}>Read SOP</button>
          </div>
        </> : <p>{line.note || 'No published procedure is available for this booked service.'}</p>}
      </section>;
    })}
    {sheet && <SopSheet procedure={sheet} D={D} onClose={() => setSheet(null)} />}
  </div>;
}
