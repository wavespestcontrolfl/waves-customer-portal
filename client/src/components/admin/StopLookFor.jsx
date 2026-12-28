// admin-ui-standard: v1
import React, { useCallback, useEffect, useState } from 'react';
import StopSheet from './StopSheet';
import { PestFacts } from '../protocols/PestIdSheet';
import { PestPhotoThumb } from '../tech/PestPhotos';
import { fieldName } from '../../lib/field-names';
import { formatETDateOnly } from '../../lib/timezone';

const FIRST = 5;
const headingStyle = { fontSize: 16, fontWeight: 600, margin: '20px 0 4px' };

// One problem, opened over the stop: its pictures, how to tell it, what to check, what it is confused with.
function ProblemSheet({ problem, request, onClose, D }) {
  const [state, setState] = useState({ entry: null, failed: false });
  const load = useCallback(async (live = () => true) => {
    setState({ entry: null, failed: false });
    try {
      const { entry } = await request(`/tech/knowledge/species/${encodeURIComponent(problem.id)}`);
      if (live()) setState({ entry, failed: !entry });
    } catch {
      if (live()) setState({ entry: null, failed: true });
    }
  }, [problem.id, request]);
  useEffect(() => {
    let open = true;
    load(() => open);
    return () => { open = false; };
  }, [load]);
  const { entry, failed } = state;
  return <StopSheet title={problem.name} onClose={onClose} D={D}>
    <div className="space-y-5 text-16 text-zinc-900">
      {failed && <div role="alert"><p style={{ margin: '0 0 12px' }}>This did not load.</p><button type="button" onClick={() => load()} style={D.action}>Try again</button></div>}
      {!entry && !failed && <p role="status">Loading…</p>}
      {entry && <PestFacts entry={entry} name={problem.name} />}
    </div>
  </StopSheet>;
}

function ProblemRow({ problem, onOpen, D }) {
  return <li style={{ borderTop: `1px solid ${D.border}` }}>
    <button type="button" className="u-focus-ring" onClick={() => onOpen(problem)} style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%', minHeight: 72, padding: '8px 0', border: 'none', background: 'transparent', color: D.heading, textAlign: 'left', cursor: 'pointer' }}>
      {problem.photo && <PestPhotoThumb photo={{ id: problem.photo }} />}
      <span style={{ minWidth: 0 }}>
        <span style={{ display: 'block', fontSize: 16, fontWeight: 500, color: D.teal }}>{problem.name}</span>
        {problem.sign && <span style={{ display: 'block', fontSize: 14, lineHeight: 1.4, color: D.muted }}>{problem.sign}</span>}
      </span>
    </button>
  </li>;
}

function ProblemList({ title, problems, onOpen, D }) {
  const [all, setAll] = useState(false);
  // A button for one more row would take as much room as the row.
  const shown = all || problems.length <= FIRST + 1 ? problems : problems.slice(0, FIRST);
  return <>
    {title && <h5 style={{ fontSize: 16, fontWeight: 500, margin: '12px 0 4px' }}>{title}</h5>}
    <ul aria-label={title || undefined} style={{ listStyle: 'none', margin: 0, padding: 0 }}>{shown.map((problem) => <ProblemRow key={problem.id} problem={problem} onOpen={onOpen} D={D} />)}</ul>
    {problems.length > shown.length && <button type="button" onClick={() => setAll(true)} style={{ ...D.action, width: '100%' }}>Show all {problems.length}{title ? ` for ${title.toLowerCase()}` : ''}</button>}
  </>;
}

// A tree & shrub stop lists palms apart from shrubs; every other service is one list.
function LookFor({ problems, month, pest, request, D }) {
  const [opened, setOpened] = useState(null);
  if (!problems?.length) return null;
  const sections = [...new Set(problems.map((problem) => problem.section || null))];
  return <section>
    <h4 style={headingStyle}>{pest ? `Which ${pest}?` : month ? `Look for in ${month}` : 'Look for'}</h4>
    {sections.map((title) => <ProblemList key={title || 'all'} title={title} problems={problems.filter((problem) => (problem.section || null) === title)} onOpen={setOpened} D={D} />)}
    {opened && <ProblemSheet problem={opened} request={request} onClose={() => setOpened(null)} D={D} />}
  </section>;
}

// null: this service has no earlier products here. `unknown`: they could not be read or tied to this address, which is not the same.
function LastProducts({ last, D }) {
  if (!last) return null;
  if (last.unknown) return <section><h4 style={headingStyle}>Used last time</h4><p style={{ margin: 0, color: D.muted }}>Could not be checked for this address.</p></section>;
  return <section>
    <h4 style={headingStyle}>Used last time, {formatETDateOnly(last.date, { month: 'long', day: 'numeric' })}{last.callback ? ' (callback)' : ''}</h4>
    <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>{last.products.map((product, i) => <li key={i} style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 12, padding: '4px 0' }}>
      <span>{fieldName(product.name)}</span>{product.amount && <span style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{product.amount}</span>}
    </li>)}</ul>
  </section>;
}

// The reference part of a stop's "Good to know": what was put down here last time, and the approved problems of this service
// that peak in the visit's month.
export default function StopLookFor({ card, request, D }) {
  return <div style={{ fontSize: 16, lineHeight: 1.6, color: D.heading, overflowWrap: 'anywhere' }}>
    <LastProducts last={card.lastProducts} D={D} />
    <LookFor problems={card.lookFor} pest={card.protocol?.procedure?.forPest} month={formatETDateOnly(card.scheduledDate, { month: 'long' })} request={request} D={D} />
  </div>;
}
