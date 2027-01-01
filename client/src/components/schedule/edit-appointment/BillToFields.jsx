// admin-ui-standard: v1
import { Button, Field, FormSection, Input, Select } from '../../ui';

const payerWith = (payers, id) => payers.find((p) => String(p.id) === String(id));
const nameOf = (p) => `${p.display_name}${p.company_name && p.company_name !== p.display_name ? ` (${p.company_name})` : ''}`;

// What leaving the choice alone does. The account's payer may be missing from the list (it did not load, or is a long one),
// and the visit still bills them: never "Customer pays" then.
function accountOption(payers, accountPayerId) {
  if (!accountPayerId) return 'Customer pays';
  const payer = payerWith(payers, accountPayerId);
  return payer ? `Account default: ${payer.display_name}` : 'Account default payer';
}

function NewPayer({ draft, setDraft, saving, error, onSave, onCancel }) {
  const box = (key) => ({ value: draft[key], onChange: (e) => setDraft((d) => ({ ...d, [key]: e.target.value })) });
  return (
    <FormSection title="New payer">
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="Name"><Input {...box('displayName')} /></Field>
        <Field label="Company"><Input {...box('companyName')} /></Field>
        <Field label="Invoice email"><Input type="email" {...box('apEmail')} /></Field>
        <Field label="Phone"><Input type="tel" {...box('apPhone')} /></Field>
      </div>
      {draft.displayName.trim() && !draft.apEmail.trim() && (
        <p className="m-0 text-14 text-alert-fg">Without an email, this payer’s invoices can’t be delivered.</p>
      )}
      {error && <p role="alert" className="m-0 text-14 text-alert-fg">{error}</p>}
      <div className="flex gap-2">
        <Button disabled={saving || !draft.displayName.trim()} onClick={onSave}>{saving ? 'Saving…' : '+ Payer'}</Button>
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </FormSection>
  );
}

// The PO goes with whoever is billed: the visit's own payer, else the account's, unless the visit is pinned to the customer.
function PoNumber({ payer, value, onChange }) {
  return (
    <div>
      <Field label="PO"><Input value={value} onChange={(e) => onChange(e.target.value)} /></Field>
      {payer?.requires_po && !String(value || '').trim() && (
        <p className="m-0 mt-1 text-14 text-alert-fg">This payer usually requires a PO. Consider adding one before billing.</p>
      )}
    </div>
  );
}

/** `accountPayerId`: who the account bills by default. `visitPayer`: the visit's saved payer, `{ id, name }`. */
export function BillToFields({ accountPayerId, visitPayer, payers, form, onChoose, onPo, canAdd, newPayer, notice }) {
  const { payerId, selfPayOverride, poNumber } = form;
  const unlisted = payerId && !payerWith(payers, payerId);
  const billedPayerId = payerId || (selfPayOverride ? null : accountPayerId);
  return (
    <div className="space-y-4">
      <Field label="Bill to">
        <Select value={selfPayOverride ? '__self__' : payerId} onChange={(e) => onChoose(e.target.value)}>
          <option value="">{accountOption(payers, accountPayerId)}</option>
          {accountPayerId && <option value="__self__">Customer pays, this visit only</option>}
          {unlisted && <option value={payerId}>{String(visitPayer?.id) === String(payerId) ? visitPayer.name : 'Payer on this visit'}</option>}
          {payers.map((p) => <option key={p.id} value={String(p.id)}>{nameOf(p)}</option>)}
          {canAdd && <option value="__new__">New payer</option>}
        </Select>
      </Field>
      {notice && <p role="status" className="m-0 text-14 text-ink-primary">{notice}</p>}
      {billedPayerId && <PoNumber payer={payerWith(payers, billedPayerId)} value={poNumber} onChange={onPo} />}
      {newPayer && <NewPayer {...newPayer} />}
    </div>
  );
}
