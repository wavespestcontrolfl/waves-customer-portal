// PROTOTYPE ONLY (not merged, not shipped): the commercial proposal page redesign, shown only in the estimate preview tool.
import { useEffect, useRef, useState } from 'react';
import CustomerReviews from '../components/estimate/CustomerReviews';
import { FieldDocument, FieldMasthead, FieldTitle } from '../components/FieldDocument';
import { fmtMoney } from '../lib/money';
import DocumentActionBar from '../components/DocumentActionBar';
import EstimateGlassTheme from '../components/estimate/glass/EstimateGlassTheme';
import { CustomerColumn } from '../components/brand';
import { CUSTOMER_SURFACE } from '../theme-customer';
import { estimateCard } from '../components/estimate/cardStyles';
import { W } from '../components/estimate/tokens';

const h2 = { fontSize: 22, lineHeight: 1.3, fontWeight: 600, color: W.blueDeeper, margin: '0 0 12px' };
const cap = { fontSize: 14, lineHeight: 1.5, color: W.textCaption };
const body = { fontSize: 16, lineHeight: 1.5, color: W.textBody };
const amt = { fontWeight: 700, color: W.blueDeeper, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' };
const row = { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 16, padding: '12px 0', borderBottom: '1px solid rgba(4,57,94,.14)' };
const gold = { display: 'block', width: '100%', minHeight: 48, border: 0, borderRadius: 12, background: '#FFD700', color: '#04395E', fontSize: 16, fontWeight: 700, cursor: 'pointer' };
const quiet = { ...gold, background: 'transparent', border: '1px solid rgba(4,57,94,.35)', fontWeight: 600 };

function Card({ title, children, ...rest }) {
  return <section data-glass="card" style={estimateCard()} {...rest}>{title ? <h2 style={h2}>{title}</h2> : null}{children}</section>;
}

function Program({ program }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ borderBottom: '1px solid rgba(4,57,94,.14)', padding: '14px 0' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'baseline' }}>
        <strong style={{ fontSize: 17, color: W.blueDeeper }}>{program.label}</strong>
        <span style={{ ...amt, fontSize: 17 }}>{fmtMoney(program.annual)} a year</span>
      </div>
      <div style={{ ...cap, marginTop: 2 }}>{program.frequencyPerYear} visits at {fmtMoney(program.pricePerApplication)}, plus tax</div>
      <ul style={{ margin: '10px 0 0', paddingLeft: 20, ...body, fontSize: 15 }}>
        {(program.inclusions || []).filter((l) => !/scheduled applications/.test(l)).slice(0, open ? 9 : 3).map((l) => <li key={l} style={{ marginBottom: 4 }}>{l.replace(/ — /g, ': ')}</li>)}
      </ul>
      {open ? <div style={{ ...cap, marginTop: 6 }}><strong>Not included:</strong> {(program.exclusions || []).map((l) => l.split(' — ')[0]).join('; ')}</div> : null}
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} style={{ minHeight: 44, background: 'none', border: 0, padding: 0, color: W.blueDeeper, fontWeight: 600, fontSize: 15, textDecoration: 'underline', cursor: 'pointer' }}>
        {open ? 'Show less' : 'Everything included, and what is not'}
      </button>
    </div>
  );
}

const PAPERS = ['Florida pest control license', 'Certificate of insurance', 'Certified operator certificate', 'Product labels and safety sheets'];
const STEPS = [['Sign online', 'No payment is due when you sign.'], ['Pick your first visit', 'Choose a day and time that suits the building.'], ['Get a report after every visit', 'Time on site, areas treated and products used.']];

function ProposalPrototype({ data, actionBar }) {
  const { proposal, estimate } = data;
  const { totals = {} } = proposal;
  const top = useRef(null);
  const [bar, setBar] = useState(false);
  useEffect(() => {
    const io = new IntersectionObserver(([e]) => setBar(!e.isIntersecting && e.boundingClientRect.top < 0));
    if (top.current) io.observe(top.current);
    return () => io.disconnect();
  }, []);
  const visits = proposal.programs.reduce((n, p) => n + p.frequencyPerYear, 0);
  const valid = new Date(estimate.expiresAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
  return (
    <div data-testid="proposal-prototype" className="ppx">
      <style>{`.ppx-cols{display:grid;gap:0 24px}.ppx-bar{position:fixed;left:0;right:0;bottom:0;z-index:5;display:flex;gap:16px;align-items:center;justify-content:space-between;padding:12px 16px calc(12px + env(safe-area-inset-bottom));background:rgba(255,255,255,.94);border-top:1px solid rgba(4,57,94,.16)}
      .ppx-aside{display:none}@media(min-width:900px){.ppx{width:min(1080px,calc(100vw - 64px));margin-left:50%;transform:translateX(-50%)}.ppx-cols{grid-template-columns:minmax(0,1fr) 340px;align-items:start}.ppx-aside{display:block;position:sticky;top:84px}.ppx-top{display:none}.ppx-bar{display:none}}`}</style>
      {actionBar}
      <div style={{ margin: '20px 0 18px' }}>
        <h1 style={{ fontSize: 'clamp(30px,5vw,42px)', lineHeight: 1.1, fontWeight: 700, color: W.blueDeeper, margin: 0 }}>Pest and mosquito control for 600 Sample Plaza Dr</h1>
        <p style={{ ...body, margin: '10px 0 0', color: W.blueDeeper }}>Prepared for Morgan Example. Valid through {valid}.</p>
        <p style={{ ...cap, margin: '4px 0 0', color: W.blueDeeper }}>Licensed and insured. Florida license JB351547.</p>
      </div>
      <div className="ppx-cols">
        <div>
          <div className="ppx-top"><Decision totals={totals} visits={visits} refer={top} /></div>
          <Card title="What you get">{proposal.programs.map((p) => <Program key={p.label} program={p} />)}
            <div style={{ ...row, borderBottom: 0, paddingBottom: 0 }}><span style={body}>Year one, before tax</span><span style={amt}>{fmtMoney(totals.annualRecurring)}</span></div>
            <div style={{ ...row, borderBottom: 0, padding: '4px 0' }}><span style={body}>Sales tax (7%)</span><span style={amt}>{fmtMoney(totals.totalTax)}</span></div>
            <div style={{ ...row, borderBottom: 0, padding: '4px 0 0' }}><strong style={{ ...body, color: W.blueDeeper }}>Year one total</strong><span style={{ ...amt, fontSize: 20 }}>{fmtMoney(totals.firstYearTotal)}</span></div>
          </Card>
          <Card title="Papers for your files">
            {PAPERS.map((p, i) => <a key={p} href="#papers" style={{ ...row, minHeight: 48, alignItems: 'center', textDecoration: 'none', borderBottom: i === PAPERS.length - 1 ? 0 : row.borderBottom }}><span style={{ ...body, color: W.blueDeeper, fontWeight: 600 }}>{p}</span><span style={{ ...cap, fontWeight: 600, color: W.blueDeeper }}>PDF</span></a>)}
          </Card>
          <CustomerReviews commercial />
          <Card title="What happens after you say yes">
            {STEPS.map(([t, d], i) => <div key={t} style={{ display: 'grid', gridTemplateColumns: '32px minmax(0,1fr)', gap: 12, padding: '10px 0' }}><span style={{ width: 32, height: 32, borderRadius: 16, background: W.blueDeeper, color: '#fff', display: 'grid', placeItems: 'center', fontWeight: 700 }}>{i + 1}</span><div><strong style={{ fontSize: 16, color: W.blueDeeper }}>{t}</strong><div style={body}>{d}</div></div></div>)}
          </Card>
          <Card title="What we need from you"><ul style={{ margin: 0, paddingLeft: 20, ...body }}>{proposal.customerResponsibilities.map((l) => <li key={l} style={{ marginBottom: 6 }}>{l}</li>)}</ul></Card>
          <Card title="Questions? Ask Adam"><button type="button" style={quiet}>Call (941) 297-5749</button></Card>
        </div>
        <aside className="ppx-aside"><Decision totals={totals} visits={visits} /></aside>
      </div>
      {bar ? <div className="ppx-bar"><span style={{ ...body, lineHeight: 1.2, color: W.blueDeeper }}><strong style={{ fontSize: 18 }}>{fmtMoney(totals.firstYearTotal)}</strong><br /><span style={cap}>first year with tax</span></span><button type="button" style={{ ...gold, width: 'auto', padding: '0 20px', whiteSpace: 'nowrap', flex: 'none' }}>Accept and sign</button></div> : null}
    </div>
  );
}

function Decision({ totals, visits, refer }) {
  return (
    <Card>
      <div style={{ fontSize: 40, lineHeight: 1.05, fontWeight: 700, color: W.blueDeeper, fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(totals.firstYearTotal)}</div>
      <div style={{ ...body, margin: '4px 0 0' }}>First year, tax included. {visits} visits.</div>
      <div style={{ ...body, margin: '0 0 14px' }}>Averages {fmtMoney(totals.firstYearTotal / 12)} a month.</div>
      <button type="button" style={gold} ref={refer}>Accept and sign</button>
      <button type="button" style={{ ...quiet, marginTop: 10 }}>Send to your board</button>
      <div style={{ ...body, fontSize: 15, marginTop: 14 }}>12-month agreement. Either side can cancel with 30 days’ written notice. No payment is due when you sign.</div>
    </Card>
  );
}

// The PDF's first page: one sheet a board can vote on.
function ProposalBoardPage({ data }) {
  const { proposal, estimate } = data;
  const { totals = {} } = proposal;
  const valid = new Date(estimate.expiresAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
  const h = (t) => <div className="field-section-heading" style={{ margin: '22px 0 8px' }}>{t}</div>;
  const line = { display: 'flex', justifyContent: 'space-between', gap: 14, padding: '8px 0', borderBottom: '1px solid #d8e0e6', fontSize: 14, lineHeight: 1.45 };
  const sign = { flex: 1, borderTop: '1px solid #04395E', paddingTop: 6, fontSize: 13, color: '#475569' };
  return (
    <FieldDocument className="estimate-document-v1" sheetClassName="doc-page">
      <FieldMasthead />
      <FieldTitle title="Pest and mosquito control" subtitle="600 Sample Plaza Dr, Sarasota, FL 34299" reference={<><div>For Morgan Example</div><strong>Valid through {valid}</strong></>} />
      <div style={{ display: 'grid', gridTemplateColumns: '1.1fr 1fr', gap: 24, alignItems: 'end', background: '#04395E', color: '#fff', padding: '20px 22px' }}>
        <div><style>{'.pb-amt.pb-amt.pb-amt.pb-amt.pb-amt{font-size:38px!important;line-height:1.05!important}'}</style><div className="pb-amt" style={{ fontSize: 38, fontWeight: 700, lineHeight: 1.05, color: '#fff' }}>{fmtMoney(totals.firstYearTotal)}</div><div style={{ fontSize: 14, marginTop: 4, color: '#fff' }}>First year, tax included</div></div>
        <div style={{ fontSize: 14, lineHeight: 1.55, color: '#fff' }}>12-month agreement. Either side can cancel with 30 days’ written notice.</div>
      </div>
      {h('What you get')}
      {proposal.programs.map((p) => <div key={p.label} style={line}><span><strong style={{ color: '#04395E' }}>{p.label}</strong><br />{p.frequencyPerYear} visits at {fmtMoney(p.pricePerApplication)}. Not included: {p.exclusions.map((l) => l.split(' — ')[0]).join('; ')}.</span><strong style={{ color: '#04395E', whiteSpace: 'nowrap' }}>{fmtMoney(p.annual)}</strong></div>)}
      <div style={line}><span>Sales tax (7%)</span><span>{fmtMoney(totals.totalTax)}</span></div>
      <div style={{ ...line, borderBottom: 0, fontWeight: 700, color: '#04395E', fontSize: 16 }}><span>First-year total</span><span>{fmtMoney(totals.firstYearTotal)}</span></div>
      {h('Who does the work')}
      <div style={{ fontSize: 14, lineHeight: 1.6 }}>Waves Pest Control, LLC, licensed and insured. Every visit ends with a report: time on site, areas treated and products used. License, insurance and product papers follow this page.</div>
      {h('Approval')}
      <div style={{ display: 'flex', gap: 22, marginTop: 52 }}><div style={sign}>Signature</div><div style={sign}>Name and title</div><div style={{ ...sign, flex: 0.6 }}>Date</div></div>
      <div style={{ fontSize: 13, color: '#475569', marginTop: 20 }}>To sign online, open your proposal link. Questions: (941) 297-5749.</div>
    </FieldDocument>
  );
}

// The estimate page's own frame (glass theme, column, action bar) around the mock-up, for the preview tool only.
export function ProposalPrototypeScreen({ data, pdf }) {
  if (pdf) return <ProposalBoardPage data={data} />;
  return (
    <div style={{ flex: 1, background: CUSTOMER_SURFACE.page, color: W.blueDeeper, display: 'flex', flexDirection: 'column' }}>
      <EstimateGlassTheme active />
      <CustomerColumn>
        <ProposalPrototype data={data} actionBar={<DocumentActionBar pdfUrl="#" pdfFileName="Waves_Estimate.pdf" shareTitle="Your Waves estimate" />} />
      </CustomerColumn>
    </div>
  );
}
