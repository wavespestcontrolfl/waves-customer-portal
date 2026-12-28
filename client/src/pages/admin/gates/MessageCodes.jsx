// admin-ui-standard: v1
// Codes customers gave in a text, a call or an email. The office reads each beside the customer's own words, then saves it.
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  CodeFields, bodyFromDraft, draftFromRow, kindLabel, phoneLabel, sourceLabel, visitChoices,
} from '../../../components/admin/AccessCodePanels';
import { InfoSheet, OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { ActionFeedback, Button } from '../../../components/ui';
import { useAdminDialogs } from '../../../hooks/useAdminDialogs';
import useOneAtATime from '../../../hooks/useOneAtATime';
import { adminFetch } from '../../../utils/admin-fetch';
import useOfficeList, { readPages } from '../followUps/useOfficeList';
import PickSearch from './PickSearch';
import { reason } from './gateWords';

const askCodes = () => readPages('/admin/access-codes/found', ['items']);
const saveCode = (id, body) => adminFetch(`/admin/access-codes/${id}/accept`, { method: 'POST', body: JSON.stringify(body) });
const dismissCode = (id) => adminFetch(`/admin/access-codes/${id}/dismiss`, { method: 'POST' });
const linkCode = (id, customerId) => adminFetch(`/admin/access-codes/${id}/link`, { method: 'POST', body: JSON.stringify({ customerId }) });
const findCustomers = (words) => adminFetch(`/admin/customers?search=${encodeURIComponent(words)}&limit=8&sort=name`);

const quoted = (words) => `“${words}”`;
const whoOf = ({ customerId, customerName, senderPhone, senderEmail }) => customerName || (customerId ? 'Customer' : phoneLabel(senderPhone) || senderEmail || 'Unknown number');
const homeOf = ({ propertyId, propertyChoices }) => propertyChoices.find(({ id }) => id === propertyId);
const says = (row) => [whoOf(row), row.suggestedCustomer?.name, row.suggestedCustomer?.address, ...row.propertyChoices.map(({ label }) => label), row.sourceQuote].join(' ').toLowerCase();

/** `all` the codes that wait, as a list of the page (useOfficeList); `codes` are the ones that `words` name. */
export function useMessageCodes(words, version) {
  const list = useOfficeList(askCodes, version);
  const all = list.data?.items || [];
  return { ...list, all, codes: all.filter((row) => says(row).includes(words.toLowerCase())) };
}

// What saving starts from, and whether something still has to be chosen: the visit of a one-visit code, or the home.
function startOf(row) {
  const choices = visitChoices(row.visitChoices, row.sourceAt, undefined, row.propertyChoices);
  const draft = draftFromRow(row, choices);
  return { choices, draft, ready: draft.life === 'visit' ? Boolean(draft.scheduledServiceId) || !choices.length : Boolean(homeOf(row)) };
}

// Sends one thing at a time, then does `after`, so a row that was settled is gone before its buttons are free. `sure` can still stop
// it: a question, asked under the same hold, so that a second tap does not ask it again.
function useSend(after) {
  const [state, setState] = useState({}); // { busy, failed }
  const once = useOneAtATime();
  const send = (button, ask, refused, sure = () => true) => once(async () => {
    if (!(await sure())) return;
    setState({ busy: button });
    try {
      await ask();
      await after();
      setState({});
    } catch (error) {
      setState({ failed: `${refused} ${reason(error)}` });
    }
  });
  return { ...state, send };
}

// `onUnsaved` hears whether something was changed here that Save has not sent yet.
function SaveForm({ row, onSaved, onUnsaved }) {
  const [{ choices, draft: start }] = useState(() => startOf(row));
  const [draft, setDraft] = useState(start);
  const { busy, failed, send } = useSend(onSaved);
  const unsaved = JSON.stringify(draft) !== JSON.stringify(start);
  useEffect(() => { onUnsaved(unsaved); return () => onUnsaved(false); }, [unsaved, onUnsaved]);
  return (
    <div className="space-y-4">
      <CodeFields idPrefix="message-code" draft={draft} setDraft={setDraft} choices={choices} busy={Boolean(busy)} homes={row.propertyChoices} needHome={!homeOf(row)} />
      {failed && <ActionFeedback error>{failed}</ActionFeedback>}
      <Button className="w-full" loading={Boolean(busy)} disabled={!draft.code.trim() && !draft.instructions.trim()}
        onClick={() => send('Save', () => saveCode(row.id, bodyFromDraft(draft, row)), 'Not saved.')}>Save</Button>
    </div>
  );
}

const find = async (words) => (await findCustomers(words)).customers;
const customerRow = ({ firstName, lastName, companyName, matchedHomeAddress, address, phone }) => ({
  name: [firstName, lastName].filter(Boolean).join(' ') || companyName || 'Customer',
  note: [matchedHomeAddress || address, phoneLabel(phone)].filter(Boolean).join(', '),
});

// Nobody on file has this number or address: the office says whose code it is.
function LinkForm({ row, onLinked }) {
  const { busy, failed, send } = useSend(onLinked);
  const link = ({ id }) => send('Link', () => linkCode(row.id, id), 'Not linked.');
  const { suggestedCustomer: maybe } = row;
  return (
    <fieldset disabled={Boolean(busy)} aria-label="Customer" className="m-0 min-w-0 space-y-3 border-0 p-0">
      <h3 className="m-0 text-18 font-medium text-zinc-900">Customer</h3>
      {failed && <ActionFeedback error>{failed}</ActionFeedback>}
      {maybe && <RowCard><OpenRow name={maybe.name} note={maybe.address} onOpen={() => link(maybe)} /></RowCard>}
      <PickSearch label="Customer" find={find} rowOf={customerRow} none="No customer matches." onPick={link} />
    </fieldset>
  );
}

function CodeSheet({ row, onSaved, onLinked, onClose }) {
  const { customerId, code, instructions, sourceQuote } = row;
  const [unsaved, setUnsaved] = useState(false);
  const { ask, dialog } = useAdminDialogs();
  const navigate = useNavigate();
  // What was typed is not dropped without a question: on the way out, and on the way to the customer.
  const leave = async (then) => { if (!unsaved || await ask('Leave without saving?', { confirmLabel: 'Leave' })) then(); };
  const profile = `/admin/customers?customerId=${customerId}`;
  const opens = unsaved ? { onOpen: () => leave(() => navigate(profile)) } : { to: profile };
  return (
    <InfoSheet title={sourceLabel(row)} swipeToClose={false} onClose={() => leave(onClose)}>
      {dialog}
      <RowCard>
        <OpenRow name={whoOf(row)} {...(customerId ? opens : { note: instructions, value: code })} />
        {sourceQuote && <li className="whitespace-pre-line break-words px-4 py-3 text-14">{quoted(sourceQuote)}</li>}
      </RowCard>
      {customerId ? <SaveForm key={row.updatedAt} row={row} onSaved={onSaved} onUnsaved={setUnsaved} /> : <LinkForm row={row} onLinked={onLinked} />}
    </InfoSheet>
  );
}

const noteOf = (row) => [
  kindLabel(row.kind), row.life === 'visit' && 'one visit', row.propertyChoices.length > 1 && homeOf(row)?.label,
].filter(Boolean).join(', ');

// Its first button does all of it when nothing is left to choose. Otherwise it opens the code, as its name does. Dismiss asks first:
// a dismissed code does not come back. The question is the row's own, so it goes when the row changes.
function CodeRow({ row, onOpen, onChanged }) {
  const { busy, failed, send } = useSend(onChanged);
  const { ask, dialog } = useAdminDialogs();
  const { id, customerId, suggestedCustomer: maybe, code, instructions, sourceQuote } = row;
  const { draft, ready } = startOf(row);
  const save = () => (ready ? send('Save', () => saveCode(id, bodyFromDraft(draft, row)), 'Not saved.') : onOpen());
  const link = () => (maybe ? send('Link', () => linkCode(id, maybe.id), 'Not linked.') : onOpen());
  const [first, act] = customerId ? ['Save', save] : ['Link', link];
  const who = whoOf(row);
  const dismiss = () => send('Dismiss', () => dismissCode(id), 'Not dismissed.', () => ask(`Dismiss the code from ${who}?`, { confirmLabel: 'Dismiss' }));
  return (
    <OpenRow name={who} value={code} onOpen={onOpen} expanded
      note={<>
        {noteOf(row)}
        {instructions && <span className="block whitespace-pre-line">{instructions}</span>}
        {maybe && <span className="block">{`May be ${[maybe.name, maybe.address].filter(Boolean).join(', ')}`}</span>}
      </>}
      action={(
        <span className="flex w-24 shrink-0 flex-col gap-2">
          <Button aria-label={`${first} the code from ${who}`} loading={busy === first} disabled={Boolean(busy)} onClick={act}>{first}</Button>
          <Button variant="ghost" aria-label={`Dismiss the code from ${who}`} loading={busy === 'Dismiss'} disabled={Boolean(busy)} onClick={dismiss}>Dismiss</Button>
        </span>
      )}>
      {sourceQuote && <p className="m-0 whitespace-pre-line break-words px-4 pb-3 text-14">{quoted(sourceQuote)}</p>}
      {failed && <ActionFeedback error className="px-4 pb-3">{failed}</ActionFeedback>}
      {dialog}
    </OpenRow>
  );
}

/** `onChanged` reads the lists again after a code was saved, linked or dismissed. A code that got its customer stays open, to be saved. */
export default function MessageCodes({ list: { all, codes }, onChanged }) {
  const [openId, setOpenId] = useState(null);
  const open = all.find(({ id }) => id === openId);
  // The answer for a code that was closed early leaves the one that is open now alone.
  const saved = async () => { await onChanged(); setOpenId((now) => (now === openId ? null : now)); };
  return (
    <>
      {codes.length > 0 && (
        <RowCard title="Codes from messages" className="mb-5 break-inside-avoid">
          {codes.map((row) => <CodeRow key={`${row.id} ${row.updatedAt}`} row={row} onOpen={() => setOpenId(row.id)} onChanged={onChanged} />)}
        </RowCard>
      )}
      {open && <CodeSheet key={open.id} row={open} onSaved={saved} onLinked={onChanged} onClose={() => setOpenId(null)} />}
    </>
  );
}
