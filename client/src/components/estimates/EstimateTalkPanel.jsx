// admin-ui-standard: v1
import { useState } from 'react';
import { directionsHref } from '../../lib/directionsHref';
import { discountLines, priceRows } from '../../lib/estimatePriceRows';
import { serviceByKey } from '../../lib/estimateServiceCatalog';
import { MapsMark } from '../admin/brandMarks';
import PricingRow from '../admin/PricingRow';
import ScopeQuestionPrompt from '../admin/ScopeQuestionPrompt';
import DictationButton from '../tech/DictationButton';
import { ActionFeedback, Button, Card, Textarea } from '../ui';
import { Ask, Figure, NumberAnswer, PickRow, RULES, ServiceList, SwipeRow, TalkBox } from './QuickEstimateParts';
import useQuickEstimate from './useQuickEstimate';

/**
 * The quick estimate: find the customer, say (or tap) what they need, send. One screen for the office
 * and for technicians. The full form stays one tap away under All details and holds the same estimate:
 * this screen only fills it in. Decision: docs/design/decisions/2026-12-24-say-the-estimate.md.
 */

const money = (value) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
const NOTE_MAX = 1000;
const HEADING = 'm-0 text-18 font-medium text-ink-primary';
const personName = (row) => [row.firstName ?? row.first_name, row.lastName ?? row.last_name].filter(Boolean).join(' ').trim() || 'No name';

// A phone number never breaks at the end of a line.
const wholePhone = (phone) => String(phone || '').replace(/-/g, '\u2011').replace(/ /g, '\u00a0');

function FindCustomer({ tool, onDone, onCancel }) {
  const { who } = tool;
  const text = who.search;
  const people = [
    ...who.customers.slice(0, 8).map((row) => ({ key: row.id, name: personName(row), facts: [row.address, wholePhone(row.phone)].filter(Boolean).join(', '), pick: () => who.pickCustomer(row) })),
    ...who.leads.slice(0, 8).map((row) => ({ key: row.id, name: personName(row), facts: ['Lead', row.address, wholePhone(row.phone)].filter(Boolean).join(', '), pick: () => who.pickLead(row) })),
  ];
  const searching = who.status === 'loading' || who.leadStatus === 'loading';
  const failed = who.status === 'error';
  return (
    <section className="space-y-3" aria-label="Customer">
      <h2 className={HEADING}>Who is it for?</h2>
      {/* The same words can come back with a full stop at the end: a search has none. */}
      <TalkBox label="Search by name, address, phone or email" title="Say a name, address or phone number" value={text}
        onChange={who.setSearch} onSay={(said) => who.setSearch(said.trim().replace(/[.!?]+$/, ''))} onEnter={() => {}}>
        {() => null}
      </TalkBox>
      {searching && <p role="status" className="m-0 text-14 text-ink-secondary">Searching…</p>}
      {failed && <ActionFeedback error onRetry={() => who.setSearch(`${text} `)}>Search failed.</ActionFeedback>}
      {people.length > 0 && <Card className={RULES}>{people.map((row) => <PickRow key={row.key} name={row.name} facts={row.facts} onPick={() => { row.pick(); onDone(); }} />)}</Card>}
      {who.status === 'done' && !searching && !people.length && <p role="status" className="m-0 text-16 text-ink-secondary">No match</p>}
      <div className="grid grid-cols-1 gap-2 sm:max-w-[320px]">
        <Button variant="primary" className="min-h-[48px]" onClick={() => tool.openDetails('customer')}>New customer</Button>
        {onCancel && <Button variant="ghost" className="min-h-[48px]" onClick={onCancel}>Cancel</Button>}
      </div>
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
        {form.leadServiceInterest && <div className="text-14 text-ink-secondary">Asked for {form.leadServiceInterest}</div>}
      </div>
      <div className="flex shrink-0 items-center">
        {form.address && <a className="flex min-h-11 min-w-11 items-center justify-center u-focus-ring" href={directionsHref(form.address)} target="_blank" rel="noopener noreferrer" aria-label="Directions"><MapsMark size={22} /></a>}
        {onChange && <Button variant="ghost" onClick={onChange}>Change</Button>}
      </div>
    </Card>
  );
}

const countText = (count) => (count ? `${count} a year` : '');
function rowFacts(service, row, tool) {
  const facts = [countText(row.count)];
  if (row.yearly) facts.push('Price for a year');
  if (service.lines[0] === 'lawn_care' && tool.lawnSqFt > 0) facts.push(`${tool.lawnSqFt.toLocaleString('en-US')} sq ft`);
  if (row.missing) facts.push('No price. Open the details');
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
  const isLawn = service.size === 'lawn';
  return (
    <SwipeRow name={service.label} onRemove={() => quick.remove(service.key)}>
      <PricingRow name={service.label} facts={rowFacts(service, row, tool)} figure={rowFigure(row)} open={open} onToggle={() => setOpen(!open)}>
        <div className="space-y-4 px-4 pb-4">
          {change && (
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
          {isLawn && (
            <div>
              <div className="text-14 text-ink-secondary">Lawn sq ft</div>
              <NumberAnswer label="Lawn sq ft" start={tool.lawnSqFt || ''} onSave={(value) => tool.set('measuredTurfSf', value)} />
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {(service.details || row.missing) && <Button variant="primary" onClick={() => tool.openDetails('services')}>All details</Button>}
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
    return <Ask question={question.label} answers={[{ label: 'All details', onPick: () => tool.openDetails('services') }, leave]} />;
  }
  const save = (value) => (service ? quick.answer(service.key, { [question.field]: value }) : tool.set(question.field, value));
  return (
    <Ask title={service?.label} question={question.label} answers={(question.options || []).map((option) => ({ label: option.label, onPick: () => save(option.value) }))}>
      {question.number && <NumberAnswer key={question.field} label={question.label} onSave={save} />}
      {question.size && tool.lookupStatus.type === 'err' && <Button variant="ghost" className="mt-2" onClick={() => tool.lookup()}>Look up the property again</Button>}
    </Ask>
  );
}

function IssueCard({ issue, tool, quick, onAgain }) {
  const done = () => quick.settle(issue);
  const leave = { label: 'Leave off', exit: true, onPick: done };
  if (issue.type === 'maybe') {
    return <Ask question={`Add ${serviceByKey(issue.key).label.toLowerCase()}?`} heard={issue.heard} answers={[{ label: 'Add', onPick: () => { quick.add(issue.key); done(); } }, leave]} />;
  }
  if (issue.type === 'count') {
    const service = serviceByKey(issue.key);
    return <Ask title={service.label} question={`We don’t sell ${issue.count} a year. ${service.change.label}`}
      answers={service.change.options.map((option) => ({ label: option.label, onPick: () => { quick.answer(issue.key, { [service.change.field]: option.value }); done(); } }))} />;
  }
  const again = { label: 'Say it again', onPick: () => { done(); onAgain(); } };
  if (issue.type === 'discount') {
    return <Ask question={tool.discounts.length ? 'That discount is not on the list' : 'Discounts need the office'} heard={issue.heard} answers={tool.discounts.length ? [again, leave] : [leave]} />;
  }
  return <Ask question="Not a service we price" heard={issue.heard} answers={[again, leave]} />;
}

const Line = ({ label, value, onRemove }) => (
  <div className="flex min-h-9 items-center justify-between gap-3 px-4 text-14 text-ink-secondary">
    <span className="min-w-0">{label}</span>
    {onRemove && <Button variant="ghost" size="sm" aria-label={`Remove ${label}`} onClick={onRemove}>Remove</Button>}
    <span className="u-nums ml-auto text-16 font-medium text-ink-primary">{value}</span>
  </div>
);

function Prices({ tool, quick, onAgain }) {
  const { rows, extras } = priceRows(tool.estimate, quick.services);
  const open = quick.question;
  const asked = open?.service?.key;
  if (!rows.length && !quick.issues.length && !quick.removed) return null;
  return (
    <Card className={RULES}>
      {rows.filter((row) => row.service.key !== asked).map((row) => <ServiceRow key={row.service.key} row={row} tool={tool} quick={quick} />)}
      {tool.estimate && extras.map((row) => (
        <div key={row.key} className="flex min-h-14 items-center gap-3 px-4 py-3">
          <span className="min-w-0 flex-1"><span className="block text-16 font-medium text-ink-primary">{row.name}</span>{row.count && <span className="mt-1 block text-14 text-ink-secondary">{countText(row.count)}</span>}</span>
          {rowFigure(row)}
        </div>
      ))}
      {quick.removed && (
        <div role="status" className="flex min-h-14 items-center justify-between py-1 pl-4 pr-1 text-16 text-ink-secondary">
          <span>{quick.removed.label} removed</span>
          <Button variant="ghost" onClick={() => { quick.removed.undo(); quick.setRemoved(null); }}>Undo</Button>
        </div>
      )}
      {quick.issues.slice(0, 1).map((issue) => <IssueCard key={issue.id} issue={issue} tool={tool} quick={quick} onAgain={onAgain} />)}
      {!quick.issues.length && open && <QuestionCard question={open} tool={tool} quick={quick} />}
      {quick.foreignDiscount && <Ask question="This discount needs the office" answers={[{ label: 'Take it off', onPick: () => quick.setDiscount('') }]} />}
    </Card>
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
      <div data-own-mic className="flex items-end gap-2">
        <Textarea aria-labelledby="client-note" className="flex-1" rows={1} maxLength={NOTE_MAX} value={form.notes || ''} onChange={(event) => write(event.target.value)} />
        <DictationButton size={48} title="Say the note" onAppend={(text) => write([form.notes?.trim(), text].filter(Boolean).join(' '))} />
      </div>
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
  const { rows } = priceRows(tool.estimate, quick.services);
  if (!priced || rows.some((row) => row.missing)) return null;
  if (tool.quoteRequired) {
    return (
      <div className="space-y-2">
        <p className="m-0 px-4 text-14 text-warn-fg">The office finishes the price before this can be sent.</p>
        <Button variant="primary" className="min-h-[48px] w-full" loading={tool.saving} disabled={busy || Boolean(tool.savedId)} onClick={() => tool.save()}>{tool.savedId ? 'Saved' : 'Save'}</Button>
      </div>
    );
  }
  return (
    <div className={`sticky bottom-0 z-[2] -mx-1 grid gap-2 bg-[var(--surface-page)] px-1 py-2 shadow-[0_32px_0_var(--surface-page)] ${tool.canPreview ? 'grid-cols-2' : 'grid-cols-1'}`}>
      {tool.canPreview && <Button variant="primary" className="min-h-[48px]" disabled={busy} onClick={quick.finish.preview}>Preview</Button>}
      <Button variant="primary" className="min-h-[48px]" loading={tool.saving || tool.sending} disabled={busy} onClick={quick.finish.send}>Send</Button>
    </div>
  );
}

function Problems({ tool, quick }) {
  return (
    <>
      {tool.loadError && <ActionFeedback error onRetry={tool.retryLoad}>{tool.loadError}</ActionFeedback>}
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
      <section className="space-y-3" aria-label="Services">
        {!hasServices && <h2 className={HEADING}>What do they need?</h2>}
        <TalkBox key={again} startOpen={again > 0} label="Search services" title="Say what they need" value={text} onChange={setText} onSay={hear} onEnter={hear}>
          {(close) => (
            <Card className="overflow-hidden">
              <ServiceList text={text} services={quick.offered.filter((service) => !onList.has(service.key))} discounts={tool.discounts.filter((row) => row.discount_key !== quick.given)}
                onService={(key) => { quick.add(key); setText(''); close(); }} onDiscount={(key) => { quick.setDiscount(key); setText(''); close(); }} />
            </Card>
          )}
        </TalkBox>
        {quick.heard && <p className="m-0 truncate px-1 text-14 text-ink-secondary" title={quick.heard}>Heard “{quick.heard}”</p>}
      </section>
      {tool.scopeOpen && <ScopeQuestionPrompt {...tool.scope} />}
      {tool.commercial && hasServices && <Card><Ask question="A commercial property needs the full form" answers={[{ label: 'All details', onPick: () => tool.openDetails('services') }]} /></Card>}
      <Prices tool={tool} quick={quick} onAgain={() => setAgain((n) => n + 1)} />
      {status && <p role="status" className="m-0 px-4 text-14 text-ink-secondary">{status}</p>}
      <Problems tool={tool} quick={quick} />
      {tool.estimate && !quick.held && (
        <div>{discountLines(tool.estimate).map((line) => <Line key={line.key} label={line.label} value={`−${money(line.amount)}${line.when ? ` ${line.when}` : ''}`} onRemove={line.key === 'given' ? () => quick.setDiscount('') : undefined} />)}</div>
      )}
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
      <WhatTheyNeed tool={tool} quick={quick} />
    </div>
  );
}
