// admin-ui-standard: v1
// The pop-ups of a document being written: a citation, and a field of a form. They change the draft, which is saved as a whole.
import { useState } from 'react';
import { addETDays, etDateString } from '../../lib/timezone';
import { InfoSheet } from '../protocols/SheetRows';
import { Button, Checkbox, Field, Input, Select, Textarea } from '../ui';
import { useLeave } from './FormParts';
import { FIELD_KINDS, kindOf } from './draftParts';

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

function PartSheet({ title, start, form, isNew, onPut, onClose, children }) {
  const changed = Object.keys(form).some((key) => form[key] !== start[key]);
  const { leave, dialog } = useLeave(changed, onClose);
  return (
    <InfoSheet title={title} swipeToClose={false} onClose={leave}>
      {dialog}
      <form className="space-y-5" onSubmit={(event) => { event.preventDefault(); onPut({ ...form, label: oneLine(form.label) }); }}>
        {children}
        <Button type="submit" className="w-full" disabled={!form.label.trim() || (!isNew && !changed)}>{isNew ? 'Add' : 'Done'}</Button>
      </form>
    </InfoSheet>
  );
}

// A citation is checked again within 90 days: the server refuses to issue a document with an older one.
const newCitation = (sections) => ({
  anchor: sections.length === 1 ? sections[0].id : '', label: '', url: '', verified_on: etDateString(), review_on: etDateString(addETDays(new Date(), 90)),
});

/** Without `citation` it is a new one. */
export function CitationSheet({ citation, sections, onPut, onClose }) {
  const [start] = useState(() => citation || newCitation(sections));
  const [form, setForm] = useState(start);
  const typed = (key) => ({ value: form[key], onChange: (event) => setForm({ ...form, [key]: event.target.value }), required: true });
  const listed = sections.some(({ id }) => id === form.anchor);
  return (
    <PartSheet title={citation ? citation.label : 'New citation'} {...{ start, form, onPut, onClose }} isNew={!citation}>
      <Field label="Section">
        <Select {...typed('anchor')}>
          {!listed && <option value={form.anchor}>{form.anchor ? `${form.anchor}, not in the text` : 'Choose'}</option>}
          {sections.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </Select>
      </Field>
      <Field label="Name"><Input {...typed('label')} maxLength={240} /></Field>
      <Field label="Link"><Input {...typed('url')} type="url" pattern="https://.+" title="A link that starts with https://" maxLength={1000} /></Field>
      <div className="grid gap-5 md:grid-cols-2">
        <Field label="Verified"><Input {...typed('verified_on')} type="date" /></Field>
        <Field label="Next review"><Input {...typed('review_on')} type="date" /></Field>
      </div>
    </PartSheet>
  );
}

/** The field at `at`, or a new one at the end. */
export function FieldSheet({ fields, at, onPut, onClose }) {
  const field = fields[at];
  const others = fields.filter((_, i) => i !== at);
  const [start] = useState(() => ({ label: '', required: true, ...field, kind: field ? kindOf(field) : 'text', after: fields[at - 1]?.id || '' }));
  const [form, setForm] = useState(start);
  const typed = (key) => ({ value: form[key], onChange: (event) => setForm({ ...form, [key]: event.target.value }) });
  const signed = others.some((other) => kindOf(other) === 'signature');
  return (
    <PartSheet title={field ? field.label : 'New field'} {...{ start, form, onPut, onClose }} isNew={!field}>
      <Field label="Name"><Textarea {...typed('label')} rows={2} maxLength={180} required /></Field>
      <Field label="Type">
        <Select {...typed('kind')}>
          {Object.entries(FIELD_KINDS).filter(([kind]) => kind !== 'signature' || !signed).map(([kind, name]) => <option key={kind} value={kind}>{name}</option>)}
        </Select>
      </Field>
      {form.kind !== 'signature' && <div><Checkbox id="field-required" label="Required" checked={form.required} onChange={(event) => setForm({ ...form, required: event.target.checked })} /></div>}
      {others.length > 0 && (
        <Field label="Place">
          <Select {...typed('after')}>
            <option value="">First</option>
            {others.map(({ id, label }) => <option key={id} value={id}>After {label}</option>)}
          </Select>
        </Field>
      )}
    </PartSheet>
  );
}
