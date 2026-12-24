// admin-ui-standard: v1
/** DEV HARNESS: the Dashboard as it is, with the bell as the one place to act, from the real admin parts, with made-up people */
import React, { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import '../index.css';
import '../styles/brand-tokens.css';
import '../styles/admin-dark.css';
import '../styles/admin-waves.css';
import '../styles/admin-bell.css';
import { Badge, Button, Card, CardBody, Field, Input, SearchInput, Select, Sheet, SheetBody, SheetFooter, SheetHeader, Textarea, UiSurface } from '../components/ui';
import AdminCommandHeader from '../components/admin/AdminCommandHeader';
import { AdminMobileTitleContext } from '../components/admin/AdminMobileTitleContext';
import { getAdminMobileTabs } from '../config/adminNavigation';
import SliderCard from '../components/dashboard/SliderCard';
import { buildMoneyCards } from '../pages/admin/dashboard/money-cards';
import CallRow, { CallSection } from '../pages/admin/calls/CallRow';
import { X } from 'lucide-react';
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
// Hours ago, what happened, one line about it, and the record View opens.
const day = new Date(); day.setUTCHours(14, 40, 0, 0);
const at = (hours) => new Date(day - hours * 36e5).toISOString();
const ITEMS = [
  [0.2, 'Estimate viewed', 'Opened twice today. $540 for termite treatment.', 'Estimate', 540, 2],
  [0.6, 'Running low', '2 tubes left. This week needs 5.', 'Stock', 0, 0, 'Sample bait gel'],
  [1.1, 'Estimate accepted', '$89 for quarterly pest control.', 'Estimate', 89, 0],
  [1.7, 'Estimate expires tomorrow', '$450 for rodent control.', 'Estimate', 450, 3],
  [2.2, 'Invoice 30 days overdue', '$219 for mosquito control.', 'Invoice', 219, 4],
  [2.6, 'Visit 1 day overdue', 'Lawn care, not finished.', 'Visit', 65, 1],
  [17, 'Payment failed', '$129 for lawn care. Card declined.', 'Invoice', 129, 1],
  [18, 'Estimate not sent', '$310 for lawn care.', 'Estimate', 310, 1],
  [19, 'Unit missing', 'Stock can\'t be counted.', 'Stock', 0, 0, 'Sample granules'],
  [20, 'Needs an estimate', 'Called about termites.', null, 0, 2],
  [21, 'Estimate declined', '$720 for termite treatment. Price too high.', 'Estimate', 720, 2],
  [22, 'May cancel', 'Skipped the last 2 visits.', null, 0, 0],
].map(([hours, status, about, doc, amount, w, product], i) => ({ id: i, no: i, name: product || name(i), address: address(i), work: WORK[w], at: at(hours), status, about, doc, amount, unsent: /not sent/.test(status), late: /failed|overdue|low/.test(status) }));
const usd = (v) => `$${v.toLocaleString()}`;
const badge = (x, q) => (!x.status && !q.called.includes(x.id) ? null : q.called.includes(x.id) ? { label: 'Calling…', tone: 'accent' } : { label: x.status, tone: x.late ? 'alert' : 'neutral' });
const first = (x) => x.name.split(' ')[0];
const draftText = (x) => {
  const hi = `Hi ${first(x)}, this is Waves Pest Control.`;
  const work = `${usd(x.amount)} estimate for ${x.work}`;
  if (x.status === 'Payment failed') return `${hi} Your ${usd(x.amount)} payment for ${x.work} did not go through. You can update your card here: [invoice link]`;
  if (x.doc === 'Visit') return `${hi} We still need to finish your ${x.work} visit. What day works for you?`;
  if (x.status === 'May cancel') return `${hi} We noticed you skipped your last 2 visits. Is there anything we can do better?`;
  if (x.doc === 'Invoice') return `${hi} Your ${usd(x.amount)} invoice for ${x.work} is past due. You can view and pay it here: [invoice link]`;
  if (x.unsent) return `${hi} Here is your ${work}: [estimate link]`;
  if (/viewed/.test(x.status)) return `${hi} Do you have any questions about your ${work}? You can approve it here: [estimate link]`;
  if (/expires/.test(x.status)) return `${hi} Your ${work} expires tomorrow. You can approve it here: [estimate link]`;
  if (/accepted/.test(x.status)) return `${hi} Thanks for approving your ${work}. What day works best for your first visit?`;
  if (/declined/.test(x.status)) return `${hi} Thanks for letting us know about your ${work}. Is there anything we can change to make it work for you?`;
  return `${hi} Thanks for reaching out. When is a good time to call you?`;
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

// Order a product that is running low, or give one its missing unit.
function StockSheet({ x, q, onClose }) {
  const [value, setValue] = useState(x.late ? '5' : '');
  const lines = x.late ? [['On hand', '2 tubes'], ['Needed this week', '5 tubes']] : [];
  return (
    <Sheet open onClose={onClose} ariaLabel={x.name} swipeToClose>
      <SheetHeader><span className="text-18 font-medium">{x.name}</span><Button variant="ghost" onClick={onClose}>Close</Button></SheetHeader>
      <SheetBody>
        {lines.map(([label, amount]) => <div key={label} className="flex justify-between border-0 border-b border-solid border-[var(--border-default)] py-4 text-16"><span>{label}</span><span className="u-nums">{amount}</span></div>)}
        <Field label={x.late ? 'Tubes to order' : 'Unit'} className="mt-4">{x.late ? <Input inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value)} /> : <Select value={value} onChange={(e) => setValue(e.target.value)}><option value="" />{['Bag', 'Pound', 'Ounce'].map((u) => <option key={u}>{u}</option>)}</Select>}</Field>
      </SheetBody>
      <SheetFooter><Button className="w-full" disabled={!value.trim()} onClick={() => q.finish(x, x.late ? 'ordered' : 'fixed')}>{x.late ? 'Order' : 'Save'}</Button></SheetFooter>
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
    const call = { key: 'call', label: 'Call', 'aria-label': `Call ${x.name}`, onClick: () => setCalled((c) => [...c, x.id]) };
    const text = { key: 'text', label: 'Text', 'aria-label': `Text ${x.name}`, onClick: () => setTexting(x) };
    const view = x.doc && !inDoc && { key: 'view', label: 'View', 'aria-label': `View ${x.doc.toLowerCase()} for ${x.name}`, onClick: () => { setTexting(null); setViewing(x); } };
    const done = !inDoc && { key: 'done', label: 'Done', 'aria-label': `Done with ${x.name}`, onClick: () => finish(x, 'done') };
    if (x.doc === 'Stock') return [{ ...view, label: x.late ? 'Order' : 'Fix', 'aria-label': `${x.late ? 'Order' : 'Fix'} ${x.name}` }, done];
    if (x.unsent) return [{ ...text, label: 'Send', 'aria-label': `Send to ${x.name}` }, view, done].filter(Boolean);
    return [call, text, view, done].filter(Boolean);
  };
  const lastGone = gone[gone.length - 1];
  const last = lastGone && { ...ITEMS.find((x) => x.id === lastGone.id), how: lastGone.how };
  const undo = () => { setGone((g) => g.slice(0, -1)); setCalled((c) => c.filter((id) => id !== last.id)); };
  const send = (x) => finish(x, 'sent');
  const closeText = () => setTexting(null);
  return { open, finish, actionsFor, texting, send, closeText, called, viewing, closeView: () => { setViewing(null); setTexting(null); }, query, setQuery, last, undo };
}

function Row({ x, q }) {
  const [open, setOpen] = useState(false);
  const texting = q.texting === x && !q.viewing;
  return (
    <CallRow id={x.id} name={x.name} status={badge(x, q)} at={x.at} preview={x.about} strong open={open} onToggle={() => setOpen(!open)}
      actions={texting ? [] : q.actionsFor(x)} note={texting ? <TextBox x={x} q={q} /> : null}>
      {x.doc !== 'Stock' && <div className="px-4 pb-3"><Place x={x} /></div>}
    </CallRow>
  );
}

const Place = ({ x }) => (
  <a className="flex min-h-11 items-center gap-2 text-14 text-ink-primary no-underline u-focus-ring" href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(x.address)}`} target="_blank" rel="noreferrer"><MapsMark size={20} /><span>{x.address}</span></a>
);

const Undo = ({ q }) => q.last && (
  <Card><CardBody className="flex items-center justify-between !py-1.5 text-14"><span className="flex min-h-11 items-center">{q.last.name} {q.last.how}</span>{q.last.how === 'done' && <Button variant="ghost" onClick={q.undo}>Undo</Button>}</CardBody></Card>
);
// The bell, opened. Only what a customer did or needs, newest first, each with its buttons.
function Notifications({ q, onClose }) {
  return (
    <div role="dialog" aria-modal="true" aria-label="Notifications" className="admin-bell-panel admin-bell-panel--mobile" style={{ zIndex: 96 }}>
      <div className="admin-bell-header"><h2 className="admin-bell-title">Notifications</h2><div className="admin-bell-header-actions"><button type="button" className="admin-bell-close waves-focus-ring" onClick={onClose} aria-label="Close"><X size={20} aria-hidden /></button></div></div>
      <div className="admin-bell-scroll" style={{ background: 'var(--surface-page)' }}>
        <UiSurface density="comfortable" className="space-y-5 p-4 pb-36 text-ui-body text-zinc-900">
          <Undo q={q} />
          <CallSection rows={q.open} renderRow={(x) => <Row key={x.id} x={x} q={q} />} />
          {!q.open.length && <Card><CardBody>All clear</CardBody></Card>}
        </UiSurface>
      </div>
      {q.viewing && (q.viewing.doc === 'Stock' ? <StockSheet x={q.viewing} q={q} onClose={q.closeView} /> : <DocSheet x={q.viewing} q={q} onClose={q.closeView} />)}
    </div>
  );
}

// Same strip as KeyNumbers.jsx TodayStrip, without its three arrow rows: those are notifications now.
const Today = () => (
  <Card className="overflow-hidden"><div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-5 p-4">
    <div><div className="u-nums text-28 font-semibold leading-none text-[var(--waves-navy)]">$0</div><div className="mt-1.5 text-14 text-ink-secondary">per tech today</div></div>
    <div><div className="mb-1.5 flex gap-1" aria-hidden>{[0, 1, 2, 3].map((i) => <span key={i} className="h-3 min-w-0 flex-1 rounded-[3px]" style={{ background: 'var(--border-default)' }} />)}</div><div className="text-14 text-ink-secondary"><b className="font-semibold text-zinc-900">0 of 4</b> stops done</div></div>
  </div>
  </Card>
);

const days = (month, totals) => totals.map((total, i) => ({ date: `2026-${month}-${String(i + 1).padStart(2, '0')}`, total }));
const spread = (weeks, count) => Array.from({ length: count }, (_, i) => Math.round(weeks[Math.floor(i / 7)] / Math.min(7, count - Math.floor(i / 7) * 7)));
const REVENUE = buildMoneyCards({
  compare: { period: { series: days('12', spread([1000, 2000, 3000, 1500], 24)), totals: { revenue: 7500 } }, against: { series: days('11', spread([2000, 2000, 2000, 1000], 24)), totals: { revenue: 7000 } } },
  revenueByMonth: { months: [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 11000, 7500].map((total, i) => ({ month: `2026-${String(i + 1).padStart(2, '0')}-01`, total })) },
}, { cashForecast: { status: 403 } })[0];

function Dashboard() {
  const [view, setView] = useState('key');
  return (
    <>
      <div className="mb-3"><SearchInput aria-label="Search" defaultValue="" /></div>
      <AdminCommandHeader title="Dashboard" sections={[{ key: 'key', label: 'Overview' }, { key: 'reports', label: 'Reports' }]} activeKey={view} onSectionChange={setView} ariaLabel="Dashboard views" navGridClassName="grid-cols-2" sticky={false} />
      {view === 'reports' ? <Card><CardBody>Reports stays as it is, without the Alerts card.</CardBody></Card> : (
        <div className="space-y-4"><Today /><SliderCard title={REVENUE.title} slides={REVENUE.slides} /></div>
      )}
    </>
  );
}

const TABS = getAdminMobileTabs('admin').map((t) => [t.icon, t.label, t.id === 'communications' && 5]);

function Shell() {
  const q = useQueue();
  const [bell, setBell] = useState(true); // opens on the bell
  return (
    <div className="admin-shell-v2" style={{ display: 'flex', height: '100dvh', overflow: 'hidden', background: 'var(--surface-page)', color: 'var(--text-primary)' }}>
      <div className="admin-mobile-topbar" style={{ position: 'fixed', top: 0, left: 0, right: 0, height: 52, display: 'flex', alignItems: 'center', gap: 8, padding: '0 8px', zIndex: 90 }}>
        <img src="./waves-logo-ui.png" alt="Waves" style={{ height: 38, marginLeft: 4 }} />
        <div style={{ flex: 1 }}><span className="admin-mobile-title">Dashboard</span></div>
        <span aria-hidden className="flex h-11 w-11 items-center justify-center text-[color:var(--waves-navy)]"><WavesFace /></span>
        <span aria-hidden className="flex h-11 w-11 items-center justify-center text-[color:var(--waves-navy)]"><SolidQrCode /></span>
        <button type="button" aria-label={`Notifications, ${q.open.length}`} onClick={() => setBell(true)} className="u-focus-ring relative flex h-11 w-11 cursor-pointer items-center justify-center border-0 bg-transparent text-[color:var(--waves-navy)]"><SolidBell />{q.open.length > 0 && <span className="absolute right-0 top-0 flex h-[22px] min-w-[22px] items-center justify-center rounded-full text-14 text-white" style={{ background: '#C8312F' }}>{q.open.length}</span>}</button>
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
      {bell && <Notifications q={q} onClose={() => setBell(false)} />}
    </div>
  );
}
if (window.matchMedia('(prefers-color-scheme: dark)').matches) document.documentElement.dataset.adminTheme = 'dark';
createRoot(document.getElementById('root')).render(<MemoryRouter><Shell /></MemoryRouter>);
