// admin-ui-standard: v1
/** DEV HARNESS: the Dashboard Overview with Alerts folded in, from the real admin parts, with made-up people */
import React, { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import '../index.css';
import '../styles/brand-tokens.css';
import '../styles/admin-dark.css';
import '../styles/admin-waves.css';
import '../styles/admin-bell.css';
import { Badge, Button, Card, CardBody, SearchInput, Sheet, SheetBody, SheetFooter, SheetHeader, Tab, TabList, Tabs, Textarea, UiSurface } from '../components/ui';
import AdminCommandHeader from '../components/admin/AdminCommandHeader';
import { AdminMobileTitleContext } from '../components/admin/AdminMobileTitleContext';
import { getAdminMobileTabs } from '../config/adminNavigation';
import SliderCard from '../components/dashboard/SliderCard';
import { buildMoneyCards } from '../pages/admin/dashboard/money-cards';
import CallRow from '../pages/admin/calls/CallRow';
import BoxWithTools from '../components/admin/BoxWithTools';
import DictationButton from '../components/tech/DictationButton';
import ActionSlider from '../components/admin/ActionSlider';
import { MapsMark } from '../components/admin/brandMarks';
import { SolidBell, SolidQrCode, WavesFace } from '../components/WavesIcons';

const FIRST = ['Maria', 'Derek', 'Joan', 'Luis', 'Priya', 'Tom', 'Kelly', 'Andre', 'Nina', 'Walt', 'Grace', 'Omar', 'Beth', 'Carl', 'Dana', 'Ivan'];
const LAST = ['Santos', 'Hill', 'Whitaker', 'Ortega', 'Shah', 'Becker', 'Monroe', 'Lewis', 'Fields', 'Park'];
const name = (i) => `${FIRST[i % 16]} ${LAST[(i * 3 + Math.floor(i / 16)) % 10]}`;
const pick = (list, i) => list[i % list.length];
const STREETS = ['Sample Palm Way', 'Sample Heron Ct', 'Sample Oak Dr', 'Sample Bay Ln', 'Sample Pine St'];
const CITIES = ['Bradenton', 'Sarasota', 'Venice', 'Parrish', 'North Port'];
const address = (i) => `${100 + i * 37} ${pick(STREETS, i)}, ${pick(CITIES, i + 2)}`;
const WORK = ['quarterly pest control', 'lawn care', 'termite treatment', 'rodent control', 'mosquito control'];
const ASKED = ['Ants in the kitchen. Wants a visit this week.', 'Roaches in the garage. Asked for a price.', 'Brown patches in the front lawn.', 'Heard scratching in the attic at night.', 'Moving in Friday. Wants the house sprayed first.', 'Mosquitoes around the pool. Asked about monthly service.'];
let n = 0;
const make = (count, group, row) => Array.from({ length: count }, (_, i) => ({ id: n, name: name(n), address: address(n), work: pick(WORK, n), no: n++, group, ...row(i) }));
const usd = (v) => `$${v.toLocaleString()}`;
const forWork = (kind, amount, id) => `${usd(amount)} ${kind.toLowerCase()} for ${pick(WORK, id)}`;
const OWED = [500, 400, 300, 200, 100];
const ITEMS = [
  ...make(12, 'Leads', (i) => ({ about: pick(ASKED, i) })),
  ...make(2, 'Estimates', (i) => ({ doc: 'Estimate', amount: [540, 450][i], status: `Expires ${['tomorrow', 'Saturday'][i]}` })),
  ...make(6, 'Estimates', (i) => ({ doc: 'Estimate', unsent: true, amount: [890, 465, 720, 310, 540, 199][i], status: 'Not sent' })),
  ...make(10, 'Estimates', (i) => ({ status: 'Needs an estimate', about: pick(ASKED, i + 3) })),
  ...make(5, 'Invoices', (i) => ({ doc: 'Invoice', amount: OWED[i], status: `${112 - i * 7} days overdue`, late: true })),
  ...make(10, 'Invoices', (i) => ({ doc: 'Invoice', unsent: true, amount: [189, 129, 245, 99, 169, 310, 149, 119, 205, 139][i], status: 'Not sent' })),
  ...make(8, 'Visits', (i) => ({ doc: 'Visit', amount: [89, 65, 145, 120, 75][i % 5], status: `${i + 1} day${i ? 's' : ''} overdue`, late: true })),
].map((x) => (x.doc ? { ...x, about: x.doc === 'Visit' ? x.work[0].toUpperCase() + x.work.slice(1) : forWork(x.doc, x.amount, x.no) } : x));
const badge = (x, q) => (!x.status && !q.called.includes(x.id) ? null : q.called.includes(x.id) ? { label: 'Calling…', tone: 'accent' } : { label: x.status, tone: x.late ? 'alert' : 'neutral' });
const first = (x) => x.name.split(' ')[0];
const draftText = (x) => {
  const hi = `Hi ${first(x)}, this is Waves Pest Control.`;
  if (x.doc === 'Visit') return `${hi} We still need to finish your ${x.work} visit. What day works for you?`;
  if (x.unsent) return `${hi} Here is your ${x.doc.toLowerCase()} for ${usd(x.amount)}: [${x.doc.toLowerCase()} link]`;
  if (x.doc === 'Invoice') return `${hi} Your invoice for ${usd(x.amount)} is past due. You can view and pay it here: [invoice link]`;
  if (x.doc) return `${hi} Your ${usd(x.amount)} estimate ${x.status.toLowerCase().replace('saturday', 'Saturday')}. You can view and approve it here: [estimate link]`;
  return `Hi ${first(x)}, this is Waves Pest Control. Thanks for reaching out. When is a good time to call you?`;
};

// Opens in place, already written: Send as it is, or change it first.
function TextBox({ x, q }) {
  const [body, setBody] = useState(() => draftText(x));
  return (
    <div className="mt-2">
      <BoxWithTools value={body} tools={<DictationButton onAppend={(t) => setBody((b) => `${b} ${t}`)} />}>
        <Textarea aria-label={`Text to ${x.name}`} rows={6} value={body} onChange={(e) => setBody(e.target.value)} className="w-full" />
      </BoxWithTools>
      <div className="mt-2 flex gap-2"><Button className="flex-1" disabled={!body.trim()} onClick={() => q.send(x)}>Send</Button><Button variant="ghost" className="flex-1" onClick={q.closeText}>Cancel</Button></div>
    </div>
  );
}

const Actions = ({ x, q, inDoc }) => (q.texting === x
  ? <TextBox x={x} q={q} />
  : <ActionSlider className="mt-2 w-full" label={`Actions for ${x.name}`} actions={q.actionsFor(x, inDoc)} />);

function DocSheet({ x, q, onClose }) {
  return (
    <Sheet open onClose={onClose} ariaLabel={`${x.doc} for ${x.name}`} swipeToClose>
      <SheetHeader><span className="text-18 font-medium">{x.doc}</span><Button variant="ghost" onClick={onClose}>Close</Button></SheetHeader>
      <SheetBody>
        <div className="flex items-center justify-between"><img src="./waves-logo-ui.png" alt="Waves" style={{ height: 64 }} /><span className="u-nums text-14 text-ink-secondary">{x.doc === 'Invoice' ? `WPC-2026-${String(1200 + x.no)}` : `Sample ${1200 + x.no}`}</span></div>
        <div className="mt-5 text-18 font-medium">{x.name}</div>
        <div className="text-14 text-ink-secondary">{x.address}</div>
        {!x.unsent && <div className={`mt-3 text-14 ${x.late ? 'text-alert-fg' : 'text-zinc-900'}`}>{x.status}</div>}
        <div className="mt-5 flex justify-between gap-3 border-0 border-t border-solid border-[var(--border-default)] py-4 text-16"><span className="first-letter:uppercase">{x.work}</span><span className="u-nums">{usd(x.amount)}</span></div>
        <div className="flex justify-between border-0 border-t border-solid border-[var(--border-default)] py-4 text-18 font-medium"><span>{x.late && x.doc === 'Invoice' ? 'Due' : 'Total'}</span><span className="u-nums">{usd(x.amount)}</span></div>
      </SheetBody>
      <SheetFooter className="!block"><Actions x={x} q={q} inDoc /></SheetFooter>
    </Sheet>
  );
}

function useQueue() {
  const [gone, setGone] = useState([]);
  const [called, setCalled] = useState([]);
  const [query, setQuery] = useState('');
  const [texting, setTexting] = useState(null);
  const [viewing, setViewing] = useState(null);
  const open = useMemo(() => ITEMS.filter((x) => !gone.some((g) => g.id === x.id) && `${x.name} ${x.status || ''} ${x.about} ${x.address}`.toLowerCase().includes(query.trim().toLowerCase())), [gone, query]);
  const finish = (x, how) => { setGone((g) => [...g, { id: x.id, how }]); setTexting(null); setViewing(null); };
  // Call is CallBridgeLink in the portal: the Waves line rings your phone, then connects the customer.
  const actionsFor = (x, inDoc) => {
    const wasCalled = called.includes(x.id);
    const call = { key: 'call', label: wasCalled ? 'Done' : 'Call', 'aria-label': `${wasCalled ? 'Done with' : 'Call'} ${x.name}`, onClick: () => (wasCalled ? finish(x, 'done') : setCalled((c) => [...c, x.id])) };
    const text = { key: 'text', label: x.unsent ? 'Send' : 'Text', 'aria-label': `${x.unsent ? 'Send to' : 'Text'} ${x.name}`, onClick: () => setTexting(x) };
    const view = x.doc && !inDoc && { key: 'view', label: 'View', 'aria-label': `View ${x.doc.toLowerCase()} for ${x.name}`, onClick: () => { setTexting(null); setViewing(x); } };
    return (x.unsent ? [text, view, call] : x.doc === 'Visit' ? [view, call, text] : [call, text, view]).filter(Boolean);
  };
  const lastGone = gone[gone.length - 1];
  const last = lastGone && { ...ITEMS.find((x) => x.id === lastGone.id), how: lastGone.how };
  const undo = () => { setGone((g) => g.slice(0, -1)); setCalled((c) => c.filter((id) => id !== last.id)); };
  const send = (x) => finish(x, 'sent');
  const closeText = () => setTexting(null);
  return { open, actionsFor, texting, send, closeText, called, viewing, closeView: () => { setViewing(null); setTexting(null); }, query, setQuery, last, undo };
}

function Row({ x, q }) {
  const [open, setOpen] = useState(false);
  const texting = q.texting === x && !q.viewing;
  return (
    <CallRow id={x.id} name={x.name} status={badge(x, q)} preview={x.about} strong open={open} onToggle={() => setOpen(!open)}
      actions={texting ? [] : q.actionsFor(x)} note={texting ? <TextBox x={x} q={q} /> : null}>
      <div className="px-4 pb-3"><Place x={x} /></div>
    </CallRow>
  );
}

const Place = ({ x }) => (
  <a className="flex min-h-11 items-center gap-2 text-14 text-ink-primary no-underline u-focus-ring" href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(x.address)}`} target="_blank" rel="noreferrer"><MapsMark size={20} /><span>{x.address}</span></a>
);

const Undo = ({ q }) => q.last && (
  <Card><CardBody className="flex items-center justify-between !py-1.5 text-14"><span className="flex min-h-11 items-center">{q.last.name} {q.last.how}</span>{q.last.how === 'done' && <Button variant="ghost" onClick={q.undo}>Undo</Button>}</CardBody></Card>
);
const GROUPS = ['Leads', 'Estimates', 'Invoices', 'Visits'];
const PAGE = 3;
// The three arrow rows on today's Overview become this card: the counts are the tabs, the people sit under them.
function Needs({ q }) {
  const [tab, setTab] = useState(GROUPS[0]);
  const [limit, setLimit] = useState(PAGE);
  const of = (g) => q.open.filter((x) => x.group === g);
  const count = (g) => (g === 'Invoices' ? usd(of(g).filter((x) => x.late).reduce((s, x) => s + x.amount, 0)) : of(g).length);
  const rows = of(tab);
  return (
    <Card className="overflow-hidden">
      <Tabs value={tab} onValueChange={(g) => { setTab(g); setLimit(PAGE); q.closeText(); }}>
        <TabList aria-label="Needs you" className="!grid grid-cols-4 !gap-0">{GROUPS.map((g) => (
          <Tab key={g} value={g} className="!flex !h-auto min-w-0 !flex-col items-center !px-0 !py-3">
            <span className="u-nums text-18 font-semibold leading-tight text-[var(--waves-navy)]">{count(g)}</span><span className="text-14 leading-tight">{g}</span>
          </Tab>))}</TabList>
      </Tabs>
      {rows.slice(0, limit).map((x) => <Row key={x.id} x={x} q={q} />)}
      {!rows.length && <CardBody>All clear</CardBody>}
      {rows.length > limit && <div className="border-0 border-t border-solid border-[var(--border-subtle)] p-3"><Button className="w-full" aria-label={`Load more ${tab.toLowerCase()}`} onClick={() => setLimit((n) => n + 10)}>Load</Button></div>}
    </Card>
  );
}

// Same strip as KeyNumbers.jsx TodayStrip, without its three arrow rows.
const Today = () => (
  <Card><div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-5 p-4">
    <div><div className="u-nums text-28 font-semibold leading-none text-[var(--waves-navy)]">$0</div><div className="mt-1.5 text-14 text-ink-secondary">per tech today</div></div>
    <div><div className="mb-1.5 flex gap-1" aria-hidden>{[0, 1, 2, 3].map((i) => <span key={i} className="h-3 min-w-0 flex-1 rounded-[3px]" style={{ background: 'var(--border-default)' }} />)}</div><div className="text-14 text-ink-secondary"><b className="font-semibold text-zinc-900">0 of 4</b> stops done</div></div>
  </div></Card>
);

const days = (month, totals) => totals.map((total, i) => ({ date: `2026-${month}-${String(i + 1).padStart(2, '0')}`, total }));
const spread = (weeks, count) => Array.from({ length: count }, (_, i) => Math.round(weeks[Math.floor(i / 7)] / Math.min(7, count - Math.floor(i / 7) * 7)));
const REVENUE = buildMoneyCards({
  compare: { period: { series: days('12', spread([1000, 2000, 3000, 1500], 24)), totals: { revenue: 7500 } }, against: { series: days('11', spread([2000, 2000, 2000, 1000], 24)), totals: { revenue: 7000 } } },
  revenueByMonth: { months: [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 11000, 7500].map((total, i) => ({ month: `2026-${String(i + 1).padStart(2, '0')}-01`, total })) },
}, { cashForecast: { status: 403 } })[0];

function Dashboard() {
  const q = useQueue();
  const [view, setView] = useState('key');
  return (
    <>
      <div className="mb-3"><SearchInput aria-label="Search" value={q.query} onChange={(e) => q.setQuery(e.target.value)} /></div>
      <AdminCommandHeader title="Dashboard" sections={[{ key: 'key', label: 'Overview' }, { key: 'reports', label: 'Reports' }]} activeKey={view} onSectionChange={setView} ariaLabel="Dashboard views" navGridClassName="grid-cols-2" sticky={false} />
      {view === 'reports' ? <Card><CardBody>Reports stays as it is, without the Alerts card.</CardBody></Card> : (
        <div className="space-y-4"><Today /><Undo q={q} /><Needs q={q} /><SliderCard title={REVENUE.title} slides={REVENUE.slides} /></div>
      )}
      {q.viewing && <DocSheet x={q.viewing} q={q} onClose={q.closeView} />}
    </>
  );
}

const TABS = getAdminMobileTabs('admin').map((t) => [t.icon, t.label, t.id === 'communications' && 5]);

function Shell() {
  return (
    <div className="admin-shell-v2" style={{ display: 'flex', height: '100dvh', overflow: 'hidden', background: 'var(--surface-page)', color: 'var(--text-primary)' }}>
      <div className="admin-mobile-topbar" style={{ position: 'fixed', top: 0, left: 0, right: 0, height: 52, display: 'flex', alignItems: 'center', gap: 8, padding: '0 8px', zIndex: 90 }}>
        <img src="./waves-logo-ui.png" alt="Waves" style={{ height: 38, marginLeft: 4 }} />
        <div style={{ flex: 1 }}><span className="admin-mobile-title">Dashboard</span></div>
        <span aria-hidden className="flex h-11 w-11 items-center justify-center text-[color:var(--waves-navy)]"><WavesFace /></span>
        <span aria-hidden className="flex h-11 w-11 items-center justify-center text-[color:var(--waves-navy)]"><SolidQrCode /></span>
        <span aria-hidden className="flex h-11 w-11 items-center justify-center text-[color:var(--waves-navy)]"><SolidBell /></span>
      </div>
      <main className="admin-main" style={{ flex: 1, minWidth: 0, overflowY: 'auto', padding: '68px 16px 72px', boxSizing: 'border-box' }}>
        <AdminMobileTitleContext.Provider value="Dashboard"><UiSurface density={"comfortable"} className="pb-36 text-ui-body text-zinc-900"><Dashboard /></UiSurface></AdminMobileTitleContext.Provider>
      </main>
      <nav aria-hidden className="admin-mobile-tabbar" style={{ position: 'fixed', bottom: 0, left: 0, right: 0, background: 'var(--surface-primary)', borderTop: '1px solid var(--border-default)', zIndex: 95 }}>
        <div style={{ display: 'flex', height: 56 }}>{TABS.map(([Icon, label, count]) => (
          <span key={label} aria-current={label === TABS[TABS.length - 1][1] ? 'page' : undefined} className="admin-mobile-tab flex flex-1 flex-col items-center justify-center gap-[3px]">
            <span className="relative inline-flex"><Icon size={22} strokeWidth={1.75} />{count && <span className="absolute -right-3 -top-1.5 flex h-[22px] min-w-[22px] items-center justify-center rounded-full text-14 text-white" style={{ background: '#C8312F' }}>{count}</span>}</span>
            <span style={{ fontSize: 14, lineHeight: 1.1, fontWeight: 500 }}>{label}</span>
          </span>))}</div>
      </nav>
    </div>
  );
}
if (window.matchMedia('(prefers-color-scheme: dark)').matches) document.documentElement.dataset.adminTheme = 'dark';
createRoot(document.getElementById('root')).render(<MemoryRouter><Shell /></MemoryRouter>);
