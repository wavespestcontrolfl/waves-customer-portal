// admin-ui-standard: v1
import { useState } from 'react';
import { directionsHref } from '../../lib/directionsHref';
import { discountLines, priceRows } from '../../lib/estimatePriceRows';
import { serviceByKey } from '../../lib/estimateServiceCatalog';
import { formatPhone } from '../../lib/formatPhone';
import { MapsMark } from '../admin/brandMarks';
import { renderWithDidYouMean, splitApproximate } from '../admin/DidYouMean';
import MoreMatches from '../admin/MoreMatches';
import PricingRow from '../admin/PricingRow';
import ScopeQuestionPrompt from '../admin/ScopeQuestionPrompt';
import { ActionFeedback, Button, Card, CloseButton, cn } from '../ui';
import PropertyFacts from './PropertyFacts';
import { Ask, DiscountPick, Figure, LawnSize, NoteBox, NumberAnswer, PersonPick, RULES, ServiceList, SwipeRow, TalkBox } from './QuickEstimateParts';
import useQuickEstimate from './useQuickEstimate';

/**
 * The quick estimate: find the customer, say (or tap) what they need, send. One screen for the office
 * and for technicians. The full form is the Details section beside it and holds the same estimate:
 * this screen only fills it in. Decision: docs/design/decisions/2026-12-24-say-the-estimate.md.
 */

const money = (value) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
const NOTE_MAX = 1000;
const HEADING = 'm-0 text-18 font-medium text-ink-primary';
const personName = (row) => [row.firstName ?? row.first_name, row.lastName ?? row.last_name].filter(Boolean).join(' ').trim() || 'No name';

function FindCustomer({ tool, onDone, onCancel }) {
  const { who } = tool;
  const text = who.search;
  // Sound-alike customers go last, after every exact match.
  const people = splitApproximate([
    ...who.customers.map((row) => ({ ...row, facts: row.address, pick: () => who.pickCustomer(row) })),
    ...who.leads.map((row) => ({ ...row, facts: ['Lead', row.address].filter(Boolean).join(', '), pick: () => who.pickLead(row) })),
  ]).rows;
  const searching = who.status === 'loading' || who.leadStatus === 'loading';
  const failed = who.status === 'error';
  return (
    <section className="space-y-3" aria-label="Customer">
      {/* The same words can come back with a full stop at the end: a search has none. */}
      <TalkBox label="Search by name, address, phone or email" title="Say a name, address or phone number" value={text}
        onChange={who.setSearch} onSay={(said) => who.setSearch(said.trim().replace(/[.!?]+$/, ''))} onEnter={() => {}}>
        {() => null}
      </TalkBox>
      <div className={cn('grid gap-2 sm:max-w-[420px]', onCancel && 'grid-cols-2')}>
        <Button variant="primary" className="min-h-[48px]" onClick={() => tool.openDetails('customer')}>New customer</Button>
        {onCancel && <Button variant="ghost" className="min-h-[48px]" onClick={onCancel}>Cancel</Button>}
      </div>
      {searching && <p role="status" className="m-0 text-14 text-ink-secondary">Searching…</p>}
      {failed && <ActionFeedback error onRetry={() => who.setSearch(`${text} `)}>Search failed.</ActionFeedback>}
      {people.length > 0 && (
        <Card className={RULES}>
          {renderWithDidYouMean(people, (row) => <PersonPick name={personName(row)} phone={formatPhone(row.phone)} facts={row.facts} onPick={() => { row.pick(); onDone(); }} />)}
          <MoreMatches {...who.paging} className="!px-4" />
        </Card>
      )}
      {who.status === 'done' && !searching && !people.length && <p role="status" className="m-0 text-16 text-ink-secondary">No match</p>}
    </section>
  );
}

function CustomerCard({ tool, onChange }) {
  const { form } = tool;
  return (
    <Card className="flex items-center justify-between gap-2 py-2 pl-4 pr-1">
      <div className="min-w-0">
        <div className="text-16 font-medium text-ink-primary [overflow-wrap:anywhere]">{form.customerName || 'No name'}</div>
        <div className="text-14 text-ink-secondary [overflow-wrap:anywhere]">{form.address || 'No address'}</div>
        {tool.commercial && <div className="text-14 text-ink-secondary">Commercial</div>}
        {form.leadServiceInterest && <div className="text-14 text-ink-secondary">Asked for {form.leadServiceInterest}</div>}
      </div>
      <div className="flex shrink-0 items-center">
        {form.address && <a className="flex min-h-11 min-w-11 items-center justify-center u-focus-ring" href={directionsHref(form.address)} target="_blank" rel="noopener noreferrer" aria-label="Directions"><MapsMark size={22} /></a>}
        {onChange && <Button variant="primary" className="mr-2" onClick={onChange}>Change</Button>}
      </div>
    </Card>
  );
}

// What has no commercial price goes to the office for a quote.
function pricedRows(tool, quick) {
  const { rows, extras } = priceRows(tool.estimate, quick.services);
  if (!tool.commercial || !rows.some((row) => row.missing)) return { rows, extras };
  // The server answers all of them with one shared quote line; each service already has its own row.
  return { rows: rows.map((row) => (row.missing ? { service: row.service, price: null, quote: true } : row)), extras: extras.filter((row) => !row.quote) };
}

const countText = (count) => (count ? `${count} a year` : '');
// The customer picks how many a year, so the usual number is not shown; another number changes the price, so it is.
const usualCount = ({ change }, count) => Boolean(change?.spokenOnly) && change.options[0].count === count;
function rowFacts(service, row) {
  const facts = [usualCount(service, row.count) ? '' : countText(row.count)];
  if (row.yearly) facts.push('Price for a year');
  facts.push(row.limit);
  if (row.missing) facts.push('No price');
  return facts.filter(Boolean).join(', ');
}

function rowFigure(row) {
  if (row.quote) return <span className="shrink-0 text-14 font-medium text-warn-fg">Office quote</span>;
  return row.price === null ? null : <Figure>{money(row.price)}</Figure>;
}

function ServiceRow({ row, tool, quick }) {
  const { service } = row;
  const [open, setOpen] = useState(false);
  const { change } = service;
  return (
    <SwipeRow name={service.label} onRemove={() => quick.remove(service.key)}>
      <PricingRow name={service.label} facts={rowFacts(service, row)} figure={rowFigure(row)} open={open} onToggle={() => setOpen(!open)}>
        <div className="space-y-4 px-4 pb-4">
          {change && !change.spokenOnly && (
            <div role="group" aria-label={change.label}>
              <div className="mb-2 text-14 text-ink-secondary">{change.label}</div>
              <div className="flex flex-wrap gap-2">
                {change.options.map((option) => {
                  const on = String(tool.form[change.field]) === option.value;
                  return <Button key={option.value} variant={on ? 'primary' : 'ghost'} aria-pressed={on} className="min-h-[48px] min-w-[64px]" onClick={() => quick.answer(service.key, { [change.field]: option.value })}>{option.label}</Button>;
                })}
              </div>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {(service.details || row.missing) && <Button variant="primary" onClick={() => tool.openDetails('services')}>Details</Button>}
            <Button variant="ghost" onClick={() => quick.remove(service.key)}>Remove</Button>
          </div>
        </div>
      </PricingRow>
    </SwipeRow>
  );
}

function QuestionCard({ question, tool, quick }) {
  const { service } = question;
  const leave = service && { label: 'Leave off', exit: true, onPick: () => quick.remove(service.key) };
  if (question.details) {
    return <Ask question={question.label} answers={[{ label: 'Details', onPick: () => tool.openDetails('services') }, leave]} />;
  }
  const save = (value) => (service ? quick.answer(service.key, { [question.field]: value }) : tool.set(question.field, value));
  return (
    <Ask title={service?.label} question={question.label} answers={(question.options || []).map((option) => ({ label: option.label, onPick: () => save(option.value) }))}>
      {question.field === 'plugArea' && <LawnSize sqFt={tool.lawnSqFt} source={tool.lawnSource} />}
      {question.number && <NumberAnswer key={question.field} label={question.label} zero={question.zero} onSave={save} />}
    </Ask>
  );
}

function IssueCard({ issue, tool, quick, onAgain }) {
  const done = () => quick.settle(issue);
  const leave = { label: 'Leave off', exit: true, onPick: done };
  if (issue.type === 'maybe') {
    return <Ask question={`Add ${serviceByKey(issue.key).label.toLowerCase()}?`} answers={[{ label: 'Add', onPick: () => { quick.add(issue.key); done(); } }, leave]} />;
  }
  if (issue.type === 'count') {
    const service = quick.serviceFor(issue.key);
    const sold = service.change?.options.filter((option) => option.count) || [];
    if (!sold.length) return <Ask title={service.label} question={issue.count === 'once' ? 'This is a yearly plan' : `We don’t sell ${issue.count} a year`} answers={[{ label: 'Keep it', onPick: done }, { label: 'Leave off', exit: true, onPick: () => { quick.remove(issue.key); done(); } }]} />;
    return <Ask title={service.label} question={`${issue.count === 'once' ? 'This is a yearly plan' : `We don’t sell ${issue.count} a year`}. ${service.change.label}`}
      answers={sold.map((option) => ({ label: option.label, onPick: () => { quick.answer(issue.key, { [service.change.field]: option.value }); done(); } }))} />;
  }
  const again = { label: 'Say it again', onPick: () => { done(); onAgain(); } };
  if (issue.type === 'discount') {
    return <Ask question={tool.discounts.length ? `“${issue.heard}” is not on the Discounts list` : 'Discounts need the office'} answers={tool.discounts.length ? [again, leave] : [leave]} />;
  }
  return <Ask question={`We don’t price “${issue.heard}”`} answers={[again, leave]} />;
}

// A discount is one more row: same look, same swipe. WaveGuard is automatic, so it cannot be removed.
function DiscountRow({ line, onRemove }) {
  const [open, setOpen] = useState(false);
  const figure = line.amount > 0 && <Figure>{`−${money(line.amount)}`}</Figure>;
  if (!onRemove) return <PlainRow name={line.name} facts={line.facts} figure={figure} />;
  return (
    <SwipeRow name={line.name} onRemove={onRemove}>
      <PricingRow name={line.name} facts={line.facts} figure={figure} open={open} onToggle={() => setOpen(!open)}>
        <div className="px-4 pb-4"><Button variant="ghost" onClick={onRemove}>Remove</Button></div>
      </PricingRow>
    </SwipeRow>
  );
}

const PlainRow = ({ name, facts, figure }) => (
  <div className="flex min-h-14 items-center gap-3 px-4 py-3">
    <span className="min-w-0 flex-1"><span className="block text-16 font-medium text-ink-primary">{name}</span>{facts && <span className="mt-1 block text-14 text-ink-secondary">{facts}</span>}</span>
    {figure}
  </div>
);

function Prices({ tool, quick, onAgain }) {
  const { rows, extras } = pricedRows(tool, quick);
  const open = quick.question;
  const asked = open?.service?.key;
  if (!rows.length && !quick.issues.length && !quick.removed) return null;
  return (
    <Card className={RULES}>
      {rows.filter((row) => row.service.key !== asked).map((row) => <ServiceRow key={row.service.key} row={row} tool={tool} quick={quick} />)}
      {tool.estimate && extras.map((row) => <PlainRow key={row.key} name={row.name} facts={countText(row.count)} figure={rowFigure(row)} />)}
      {quick.removed && (
        <div role="status" className="flex min-h-14 items-center justify-between py-1 pl-4 pr-1 text-16 text-ink-secondary">
          <span>{quick.removed.label} removed</span>
          <Button variant="primary" className="mr-2" onClick={() => { quick.removed.undo(); quick.setRemoved(null); }}>Undo</Button>
        </div>
      )}
      {quick.issues.slice(0, 1).map((issue) => <IssueCard key={issue.id} issue={issue} tool={tool} quick={quick} onAgain={onAgain} />)}
      {!quick.issues.length && open && <QuestionCard question={open} tool={tool} quick={quick} />}
      {quick.foreignDiscount && <Ask question="This discount needs the office" answers={[{ label: 'Take it off', onPick: () => quick.setDiscount('') }]} />}
    </Card>
  );
}

// WaveGuard, and the discount somebody gave. An estimate holds one of those, so a second pick replaces it.
function Discounts({ tool, quick }) {
  const [picking, setPicking] = useState(false);
  const lines = tool.estimate && !quick.held ? discountLines(tool.estimate) : [];
  const choices = tool.discounts.filter((row) => row.discount_key !== quick.given);
  if (!lines.length && !choices.length) return null;
  return (
    <section aria-labelledby="quick-discounts" className="space-y-2">
      <div className="flex min-h-11 items-center justify-between">
        <h2 id="quick-discounts" className={HEADING}>Discounts</h2>
        {picking && <CloseButton onClick={() => setPicking(false)} />}
        {!picking && choices.length > 0 && <Button variant="primary" onClick={() => setPicking(true)}>{quick.given ? 'Change' : 'Add'}</Button>}
      </div>
      {picking && <Card className={RULES}>{choices.map((row) => <DiscountPick key={row.discount_key} row={row} onDiscount={(key) => { quick.setDiscount(key); setPicking(false); }} />)}</Card>}
      {!picking && lines.length > 0 && <Card className={RULES}>{lines.map((line) => <DiscountRow key={line.key} line={line} onRemove={line.key === 'given' ? () => quick.setDiscount('') : undefined} />)}</Card>}
    </section>
  );
}

function ClientNote({ tool }) {
  const { form, set } = tool;
  const write = (text) => {
    set('notes', text.slice(0, NOTE_MAX));
    if (!form.clientNoteShown) set('clientNoteShown', true);
  };
  return (
    <section aria-labelledby="client-note" className="space-y-2">
      <h2 id="client-note" className={HEADING}>Note to the customer</h2>
      <NoteBox labelledBy="client-note" title="Say the note" maxLength={NOTE_MAX} value={form.notes || ''} onChange={write} onSay={(text) => write([form.notes?.trim(), text].filter(Boolean).join(' '))} />
    </section>
  );
}

function statusLine(tool, quick) {
  if (quick.looking) return 'Looking up the property…';
  if (tool.generating) return 'Getting the price…';
  return '';
}

function Finish({ tool, quick }) {
  const busy = tool.generating || tool.saving || tool.sending;
  const priced = Boolean(tool.estimate) && !quick.held;
  const { rows } = pricedRows(tool, quick);
  if (!priced || rows.some((row) => row.missing)) return null;
  if (tool.quoteRequired || rows.some((row) => row.quote)) {
    return (
      <div className="space-y-2">
        <p className="m-0 px-4 text-14 text-warn-fg">The office finishes the price before this can be sent.</p>
        <div className={`grid gap-2 ${tool.buildProposal ? 'grid-cols-2' : 'grid-cols-1'}`}>
          <Button variant="primary" className="min-h-[48px]" loading={tool.saving} disabled={busy || Boolean(tool.savedId)} onClick={() => tool.save()}>{tool.savedId ? 'Saved' : 'Save'}</Button>
          {tool.buildProposal && <Button variant="primary" className="min-h-[48px]" disabled={busy} onClick={tool.buildProposal}>Proposal</Button>}
        </div>
      </div>
    );
  }
  return (
    <div className="sticky bottom-0 z-[2] -mx-1 grid gap-2 bg-[var(--surface-page)] px-1 py-2 shadow-[0_32px_0_var(--surface-page)] grid-cols-2">
      <Button variant="primary" className="min-h-[48px]" disabled={busy} onClick={quick.finish.preview}>Preview</Button>
      <Button variant="primary" className="min-h-[48px]" loading={tool.saving || tool.sending} disabled={busy} onClick={quick.finish.send}>Send</Button>
    </div>
  );
}

function Problems({ tool, quick }) {
  return (
    <>
      {tool.loadError && <ActionFeedback error onRetry={tool.retryLoad}>{tool.loadError}</ActionFeedback>}
      {quick.services.length > 0 && tool.lookupStatus.type === 'err' && <ActionFeedback error onRetry={() => tool.lookup()}>Property lookup failed</ActionFeedback>}
      {quick.price.problem && <ActionFeedback error onRetry={quick.price.retry}>{quick.price.problem}</ActionFeedback>}
      {tool.reopenNotice && <ActionFeedback>{tool.reopenNotice}</ActionFeedback>}
      {tool.saveError && <ActionFeedback error>{tool.saveError}</ActionFeedback>}
    </>
  );
}

function WhatTheyNeed({ tool, quick }) {
  const [text, setText] = useState('');
  const [again, setAgain] = useState(0);
  const hear = (said) => { setText(''); quick.hear(said); };
  const hasServices = quick.services.length > 0;
  const onList = new Set(quick.services.map((service) => service.key));
  const status = statusLine(tool, quick);
  return (
    <>
      <section className="space-y-2" aria-labelledby="quick-services">
        <h2 id="quick-services" className={HEADING}>Services</h2>
        <TalkBox key={again} startOpen={again > 0} listed={!hasServices && !quick.issues.length} label="Search services" title="Say what they need" value={text} onChange={setText} onSay={hear} onEnter={hear}>
          {(close) => (
            <ServiceList text={text} services={quick.offered} onList={onList} discounts={tool.discounts.filter((row) => row.discount_key !== quick.given)}
              onService={(key) => { if (onList.has(key)) quick.remove(key); else quick.add(key); setText(''); close(); }} onDiscount={(key) => { quick.setDiscount(key); setText(''); close(); }} />
          )}
        </TalkBox>
      </section>
      {tool.scopeOpen && <ScopeQuestionPrompt {...tool.scope} />}
      <Prices tool={tool} quick={quick} onAgain={() => setAgain((n) => n + 1)} />
      {hasServices && <Discounts tool={tool} quick={quick} />}
      {status && <p role="status" className="m-0 px-4 text-14 text-ink-secondary">{status}</p>}
      <Problems tool={tool} quick={quick} />
      {hasServices && <ClientNote tool={tool} />}
      <Finish tool={tool} quick={quick} />
    </>
  );
}

export default function EstimateTalkPanel({ tool }) {
  const [changing, setChanging] = useState(false);
  const quick = useQuickEstimate(tool);
  const known = Boolean(tool.form.address || tool.form.customerId || tool.form.leadId || tool.form.customerName);
  if (!known || changing) return <div className="max-w-[720px] pb-7"><FindCustomer tool={tool} onDone={() => setChanging(false)} onCancel={known ? () => setChanging(false) : undefined} /></div>;
  return (
    <div className="max-w-[720px] space-y-4 pb-7">
      <CustomerCard tool={tool} onChange={tool.canChangeCustomer ? () => setChanging(true) : undefined} />
      <PropertyFacts tool={tool} />
      <WhatTheyNeed tool={tool} quick={quick} />
    </div>
  );
}
