import { useEffect, useState } from 'react';
import { CalendarDays, ChevronRight, ExternalLink, FileText, X } from 'lucide-react';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString, formatETDate, formatETDateOnly } from '../../lib/timezone';
import { formatArrivalWindow2h } from '../../lib/arrivalWindowDisplay';
import { appointmentUrl, scheduleDayUrl } from '../schedule/visitActions';
import { SmsCustomerContextStrip } from './SmsThreadAssistPanels';

const shortDate = { month: 'short', day: 'numeric' };
const fullDate = { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' };
const quoteLabels = { draft: 'Draft', sent: 'Sent', viewed: 'Viewed', scheduled: 'Scheduled' };

async function readVisit(id, customerId, day, options) {
  const job = await adminFetch(`/admin/dispatch/jobs/${encodeURIComponent(id)}`, options);
  if (job?.id !== id || job.customer_id !== customerId || !['pending', 'confirmed'].includes(job.status)) return null;
  if (String(job.scheduled_date).slice(0, 10) !== day || day < etDateString()) return null;
  return {
    name: [job.customer_first_name, job.customer_last_name].filter(Boolean).join(' '),
    service: job.service_type, address: job.address, href: appointmentUrl(id, day),
    fields: [
      ['Date', formatETDateOnly(day, fullDate)],
      ['Arrival window', formatArrivalWindow2h(job.window_start, job.window_end)],
      ['Technician', job.tech_full_name || 'Unassigned'],
      ['Status', job.status === 'confirmed' ? 'Confirmed' : 'Pending'],
    ],
  };
}

async function readQuote(id, customerId, options) {
  const data = await adminFetch(`/admin/estimates?selectedQuote=${encodeURIComponent(id)}&limit=1`, options);
  const quote = data?.estimates?.find((item) => item.id === id && item.customerId === customerId);
  if (!quote || !Object.hasOwn(quoteLabels, quote.status)) return null;
  return {
    name: quote.customerName, service: quote.serviceInterest, address: quote.address,
    href: `/admin/pipeline?tab=estimates&selectedQuote=${encodeURIComponent(id)}`,
    summary: { status: quote.status, monthlyTotal: quote.monthlyTotal, onetimeTotal: quote.onetimeTotal },
    fields: [
      ['Created', quote.createdAt && formatETDate(quote.createdAt, fullDate)],
      ['Expires', quote.expiresAt && formatETDate(quote.expiresAt, fullDate)],
    ],
  };
}

function CheckScheduleDay() {
  const [date, setDate] = useState('');
  return (
    <div className="my-2 border-t border-zinc-200 pt-3">
      <label className="flex flex-wrap items-center justify-between gap-2 font-medium">
        Check another day
        <input type="date" min="1000-01-01" max="9999-12-31"
          onChange={(event) => setDate(event.target.validity.valid ? event.target.value : '')}
          className="u-focus-ring min-h-11 min-w-0 max-w-full rounded-[10px] border border-zinc-300 bg-white px-2 text-16 text-zinc-900" />
      </label>
      {date && <a className="u-focus-ring mt-3 flex min-h-11 items-center justify-center gap-2 rounded-[10px] bg-[#ffd700] px-2 text-center font-medium no-underline !text-[#04395e]"
        href={scheduleDayUrl(date)} target="_blank" rel="noopener noreferrer">
        Open {formatETDateOnly(date, { weekday: 'short', ...shortDate })} in Schedule
        <ExternalLink size={16} aria-hidden /><span className="sr-only">in a new tab</span>
      </a>}
    </div>
  );
}

function RecordDetails({ record, visit }) {
  return <div className="text-14 text-ink-primary [overflow-wrap:anywhere]">
    <div className="mb-4">
      <div className="text-18 font-medium">{record.name}</div>
      {record.service && <div className="mt-1 font-medium text-sky-700">{record.service}</div>}
      {record.address && <div className="mt-1 text-ink-secondary">{record.address}</div>}
    </div>
    {record.summary && <SmsCustomerContextStrip threadContext={{ openQuote: record.summary }} />}
    <dl className="m-0">
      {record.fields.map(([label, value]) => value && (
        <div key={label} className="flex flex-wrap justify-between gap-x-3 border-t border-zinc-200 py-2">
          <dt className="text-ink-secondary">{label}</dt><dd className="m-0 font-medium">{value}</dd>
        </div>
      ))}
    </dl>
    {visit && <CheckScheduleDay />}
    <a href={record.href} target="_blank" rel="noopener noreferrer"
      className="u-focus-ring mt-2 inline-flex min-h-11 items-center gap-2 font-medium text-sky-700 underline">
      {visit ? 'Open in Schedule' : 'Open in Quotes'}<ExternalLink size={16} aria-hidden />
      <span className="sr-only">in a new tab</span>
    </a>
  </div>;
}

function RecordDialog({ id, customerId, day, close }) {
  const visit = Boolean(day);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal, redirectOn401: false };
    const load = day ? readVisit(id, customerId, day, options) : readQuote(id, customerId, options);
    load.then((record) => {
      if (!controller.signal.aborted) setResult({ record });
    }).catch((error) => {
      if (!controller.signal.aborted) setResult({ retry: ![401, 403, 404].includes(error.status) });
    });
    return () => controller.abort();
  }, [id, customerId, day, attempt]);

  return <Dialog open size="sm" onClose={close} className="overflow-hidden !rounded-2xl shadow-xl"
    style={{ top: 'var(--vv-offset-top, 0px)', bottom: 'auto', height: 'calc(var(--admin-vh, 100%) - var(--vv-offset-top, 0px))' }}>
    <DialogHeader className="flex items-center justify-between gap-2 !py-2">
      <DialogTitle>{visit ? 'Visit details' : 'Quote details'}</DialogTitle>
      <Button variant="ghost" type="button" onClick={close} aria-label="Close details" density="comfortable" className="min-h-11 !px-3"><X size={18} aria-hidden /></Button>
    </DialogHeader>
    <DialogBody>
      {!result && <div role="status" className="text-14 text-ink-secondary">Loading details…</div>}
      {result?.record && <RecordDetails record={result.record} visit={visit} />}
      {result && !result.record && <div role="alert" className="text-14 text-ink-secondary">
        {result.retry ? <>Couldn’t load details. <Button type="button" variant="secondary" density="comfortable" onClick={() => {
          setResult(null);
          setAttempt((n) => n + 1);
        }}>Retry</Button></> : 'This record changed or is no longer available.'}
      </div>}
    </DialogBody>
    <DialogFooter>
      <Button type="button" variant="primary" density="comfortable" className="min-h-11 w-full !rounded-[10px] !border-[#e0bd00] !bg-[#ffd700] !text-16 !text-[#04395e] hover:!bg-[#f2cb00]" onClick={close}>Back to Messages</Button>
    </DialogFooter>
  </Dialog>;
}

function RecordButton({ icon: Icon, label, detail, id, customerId, day }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" aria-haspopup="dialog" onClick={(event) => {
      event.currentTarget.focus({ preventScroll: true });
      setOpen(true);
    }} className="u-focus-ring flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[10px] border border-solid border-[var(--waves-ice-border)] bg-[var(--waves-ice)] px-2 py-1 text-left text-14 leading-tight text-[var(--waves-navy)]">
      <Icon size={17} className="shrink-0" aria-hidden />
      <span className="min-w-0 flex-1"><span className="block font-medium">{label}</span>{detail}</span>
      <ChevronRight size={15} className="shrink-0" aria-hidden />
    </button>
    {open && <RecordDialog id={id} customerId={customerId} day={day} close={() => setOpen(false)} />}
  </>;
}

export default function ConversationRecords({ customerId, context }) {
  const { nextVisit, openQuote } = context;
  const day = String(nextVisit?.scheduledDate).slice(0, 10);
  const visit = nextVisit?.id && /^\d{4}-\d{2}-\d{2}$/.test(day);
  const quote = openQuote?.id && Object.hasOwn(quoteLabels, openQuote.status);
  if (!visit && !quote) return null;
  return <div className="flex w-full gap-2 md:basis-full md:[&>button]:max-w-64">
    {visit && <RecordButton key={`visit-${nextVisit.id}-${day}`} icon={CalendarDays} label="Next visit"
      detail={formatETDateOnly(day, shortDate)} id={nextVisit.id} customerId={customerId} day={day} />}
    {quote && <RecordButton key={`quote-${openQuote.id}`} icon={FileText} label="Quote"
      detail={quoteLabels[openQuote.status]} id={openQuote.id} customerId={customerId} />}
  </div>;
}
