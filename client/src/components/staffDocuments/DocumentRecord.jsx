// admin-ui-standard: v1
// Records of a form or a procedure: fill in a new one, open a saved one, take its PDF.
import { useEffect, useRef, useState } from 'react';
import { etDatetimeLocalValue } from '../../lib/timezone';
import { OpenRow, RowCard } from '../protocols/SheetRows';
import { ActionFeedback, Button, Checkbox, Field, Input, Select, Textarea } from '../ui';
import { FormCard, SignatureName } from './FormParts';
import { savePdfBlob } from '../../lib/savePdfBlob';
import { request, dateLabel, signedNameValid } from './common';

// Prefill a NEW record from the staff record (GATE_STAFF_DOC_PREFILL, flag on the detail). It fills only
// fields that are still empty, or that still hold the value the last prefill put there (owner change).
// A typed value always wins. A failed prefill is silent: the form just stays empty.
function usePrefill({ detail, canWrite, record, owner, setAnswers }) {
  const enabled = Boolean(detail.prefill && detail.rendered?.kind === 'form' && canWrite && !record); const versionId = detail.version.id;
  const [prefilled, setPrefilled] = useState({});
  const applied = useRef({});
  useEffect(() => {
    // A saved record keeps its own answers: only forget what the prefill put in.
    if (!enabled) { applied.current = {}; setPrefilled({}); return undefined; }
    // Owner or version changed on a new record: drop the last prefill's values (unless edited)
    // BEFORE asking again, so a slow or failed request never leaves another person's details here.
    const previous = applied.current;
    applied.current = {}; setPrefilled({});
    if (Object.keys(previous).length) {
      setAnswers(current => {
        const cleared = { ...current };
        for (const [id, value] of Object.entries(previous)) if (cleared[id] === value) delete cleared[id];
        return cleared;
      });
    }
    const controller = new AbortController();
    request(`/versions/${versionId}/prefill?owner_id=${encodeURIComponent(owner)}`, undefined, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      const next = result.answers || {};
      setAnswers(current => {
        const merged = { ...current };
        for (const [id, value] of Object.entries(next)) if (!current[id]) merged[id] = value;
        return merged;
      });
      applied.current = next; setPrefilled(next);
    }).catch(() => {});
    return () => controller.abort();
  }, [enabled, versionId, owner, setAnswers]);
  return prefilled;
}

function PrefillNote({ hidden, fields, prefilled, answers }) {
  if (hidden) return null;
  const labels = fields.filter(field => prefilled[field.id] && answers[field.id] === prefilled[field.id]).map(field => field.label);
  return labels.length ? <p className="m-0">Filled from the staff record: {labels.join(', ')}. Check each before you save.</p> : null;
}

function clearSignerAnswers(fields, rawAnswers) {
  const cleaned = { ...(rawAnswers || {}) };
  for (const field of fields) {
    if (field.type === 'checkbox') cleaned[field.id] = false;
    else if (field.id === 'signed-name' && field.type === 'text') cleaned[field.id] = '';
  }
  return cleaned;
}

// `assigningOther`: a record for somebody else, who ticks and signs it themselves.
function RecordFields({ fields, answers, setAnswers, assigningOther }) {
  return fields.map(({ id, type, label: name, required }) => {
    const label = `${name}${required ? ' *' : ''}`;
    const value = answers[id] || '';
    const answer = (next) => setAnswers({ ...answers, [id]: next });
    const typed = (event) => answer(event.target.value);
    if (type === 'checkbox') {
      return <div key={id}><Checkbox id={`record-${id}`} label={label} disabled={assigningOther} checked={!assigningOther && value === true} onChange={(event) => answer(event.target.checked)} /></div>;
    }
    if (id === 'signed-name' && type === 'text') {
      return assigningOther ? <Field key={id} label={label}><Input disabled placeholder="Filled by the assigned staff member" value="" readOnly /></Field>
        : <SignatureName key={id} label={label} value={value} onChange={answer} />;
    }
    return <Field key={id} label={label}>{type === 'textarea' ? <Textarea rows={4} value={value} onChange={typed} /> : <Input type={type === 'date' ? 'date' : 'text'} value={value} onChange={typed} />}</Field>;
  });
}

// The office picks among everybody's records; a technician only has their own, so their name would say nothing.
function SavedRecordsPicker({ record, records, manage, canWrite, isSignatureForm, onSelect }) {
  if (!records.length) return null;
  const state = ({ completed_at: completed, answers }) => {
    if (!completed) return 'Open';
    return isSignatureForm && signedNameValid(answers?.['signed-name']) ? 'Signed' : 'Completed';
  };
  return (
    <Field label="Saved records">
      <Select value={record?.id || ''} onChange={(event) => onSelect(records.find((item) => item.id === event.target.value) || null)}>
        <option value="">{canWrite ? 'New' : 'Choose a record'}</option>
        {records.map((item) => <option key={item.id} value={item.id}>{[manage && item.owner_name, state(item), dateLabel(item.created_at)].filter(Boolean).join(', ')}</option>)}
      </Select>
    </Field>
  );
}

function computeRecordState({ rendered, answers, owner, selfId, canWrite, record, records }) {
  const signatureField = rendered.metadata.fields.find(field => field.id === 'signed-name' && field.type === 'text' && field.required === true);
  const isSignatureForm = rendered.kind === 'form' && Boolean(signatureField);
  const signedName = String(answers['signed-name'] || '');
  const signatureReady = !isSignatureForm || signedNameValid(signedName);
  const requiredFieldsReady = rendered.metadata.fields.every(field => {
    if (!field.required) return true;
    if (field.type === 'checkbox') return answers[field.id] === true;
    if (field.id === 'signed-name' && field.type === 'text') return signedNameValid(answers[field.id]);
    return Boolean(String(answers[field.id] || '').trim());
  });
  const canSignNow = owner === selfId && (!isSignatureForm || (signatureReady && requiredFieldsReady));
  const locked = !canWrite || Boolean(record?.completed_at);
  const selectableRecords = [...new Map([...records, ...(record ? [record] : [])].map(item => [item.id, item])).values()];
  return { isSignatureForm, canSignNow, locked, selectableRecords };
}

// Only the office keeps a record for somebody else.
function RecordOwnerAndDue({ manage, assignable, record, owner, setOwner, due, setDue }) {
  const missingOwner = Boolean(record?.owner_id) && !assignable.some(person => person.id === record.owner_id);
  return (
    <div className="grid gap-4 md:grid-cols-2">
      {manage && <Field label="Record owner"><Select required value={owner} onChange={(event) => setOwner(event.target.value)}>
        {missingOwner && <option value={record.owner_id}>{record.owner_name || `Former staff (${record.owner_id.slice(0, 8)})`}</option>}
        {assignable.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
      </Select></Field>}
      <Field label="Next action due (Eastern)"><Input required type="datetime-local" value={due} onChange={(event) => setDue(event.target.value)} /></Field>
    </div>
  );
}

function ProcedureSteps({ kind, sections, steps, setSteps }) {
  if (kind !== 'procedure') return null;
  return (
    <div className="grid justify-items-start">
      {sections.map(({ id, number, title }) => (
        <Checkbox key={id} id={`step-${id}`} label={`${number}. ${title}`} checked={steps.includes(id)}
          onChange={(event) => setSteps(event.target.checked ? [...steps, id] : steps.filter((step) => step !== id))} />
      ))}
    </div>
  );
}

function RecordActions({ state: { isSignatureForm, canSignNow, locked }, manage, record, assigningOther, onSave, onDownload }) {
  if (locked) return null;
  // Somebody signing for themselves signs in one go: only the office, or a record already saved, is kept open.
  const canKeepOpen = !isSignatureForm || manage || Boolean(record);
  const mine = isSignatureForm ? 'Your typed name is your electronic signature under Florida Statutes 668.50.' : 'A completed record cannot be changed.';
  return (
    <>
      <p className="m-0">{assigningOther ? 'The assigned owner must complete this record.' : mine}</p>
      <div className="flex flex-wrap gap-2">
        <Button disabled={!canSignNow} onClick={() => onSave(true)}>{isSignatureForm ? 'Sign' : 'Complete'}</Button>
        {canKeepOpen && <Button onClick={() => onSave(false)}>Save</Button>}
        {record && <Button aria-label="Record PDF" onClick={onDownload}>PDF</Button>}
      </div>
    </>
  );
}

// A record nothing can be written on any more: who signed it or whose it is, when, and its PDF.
function ClosedRecord({ record, isSignatureForm, busy, onDownload }) {
  const typed = record.answers?.['signed-name'];
  const signed = Boolean(record.completed_at) && isSignatureForm && signedNameValid(typed);
  const who = signed ? String(typed).trim() : record.owner_name;
  const when = dateLabel(record.completed_at || record.created_at);
  return (
    <RowCard title={signed ? 'Signed' : record.completed_at ? 'Completed' : 'Open'}>
      <OpenRow name={who || when} note={who && when} action={<Button aria-label="Record PDF" disabled={busy} onClick={onDownload}>PDF</Button>} />
    </RowCard>
  );
}

function recordHeading(kind, isSignatureForm, locked) {
  if (kind === 'procedure') return 'Checklist';
  return isSignatureForm && !locked ? 'Sign' : 'Record';
}

export default function DocumentRecord({ detail, people, selfId, manage, canWrite, onSaved }) {
  const { version, rendered, records } = detail;
  const [record, setRecord] = useState(null);
  const [answers, setAnswers] = useState({});
  const [steps, setSteps] = useState([]);
  const [owner, setOwner] = useState(selfId);
  const [due, setDue] = useState(etDatetimeLocalValue(new Date(Date.now() + 86400000)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const state = computeRecordState({ rendered, answers, owner, selfId, canWrite, record, records });

  function selectRecord(next) {
    const untouchedAssignedDraft = Boolean(
      state.isSignatureForm && next && !next.completed_at
      && next.created_by && next.created_by !== selfId && next.updated_at === next.created_at,
    );
    const loadedAnswers = untouchedAssignedDraft ? clearSignerAnswers(rendered.metadata.fields, next.answers) : (next?.answers || {});
    setRecord(next); setAnswers(loadedAnswers); setSteps(next?.completed_steps || []);
    setOwner(next?.owner_id || selfId); setDue(etDatetimeLocalValue(next?.due_at || new Date(Date.now() + 86400000)));
  }
  async function save(complete) {
    setBusy(true); setError('');
    try {
      const outboundAnswers = state.isSignatureForm && owner !== selfId ? clearSignerAnswers(rendered.metadata.fields, answers) : answers;
      const payload = { content_hash: version.content_hash, answers: outboundAnswers, completed_steps: steps, owner_id: owner, due_at: due, complete,
        ...(record ? { id: record.id, base_updated_at: record.updated_at } : {}) };
      const result = await request(`/versions/${version.id}/records`, payload);
      // The answer has no names; the list read with the page does.
      selectRecord({ owner_name: people.find(person => person.id === result.record.owner_id)?.name, ...result.record }); onSaved(complete ? (state.isSignatureForm ? 'Agreement signed and saved.' : 'Completion record saved.') : 'Open record saved.');
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }
  async function download() {
    setBusy(true); setError('');
    try {
      const blob = await request(`/${detail.document.id}/pdf?version=${version.id}&record=${record.id}`);
      const slug = detail.document.template_key || 'staff-record';
      const isSigned = Boolean(record.completed_at && state.isSignatureForm && signedNameValid(record.answers?.['signed-name']));
      const shortId = String(record.id || '').replace(/[^a-z0-9-]+/gi, '').slice(0, 8);
      await savePdfBlob(blob, `${slug}-v${version.version_number || 1}-${isSigned ? 'signed' : 'record'}${shortId ? `-${shortId}` : ''}.pdf`);
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  const prefilled = usePrefill({ detail, canWrite, record, owner, setAnswers });
  const assignable = people.filter(person => (manage || person.id === selfId) && (detail.document.staff_access !== 'admin' || person.role === 'admin'));

  if (!canWrite && !state.selectableRecords.length) return null;
  const { isSignatureForm, locked } = state;
  const assigningOther = !locked && owner !== selfId;
  const { metadata: { fields }, kind, sections } = rendered;
  return (
    <>
      <FormCard title={recordHeading(kind, isSignatureForm, locked)}>
        <SavedRecordsPicker {...{ record, manage, canWrite, isSignatureForm }} records={state.selectableRecords} onSelect={selectRecord} />
        {(canWrite || record) && (
          <fieldset disabled={busy || locked} className="m-0 min-w-0 space-y-4 border-0 p-0">
            {(manage || !isSignatureForm) && <RecordOwnerAndDue {...{ manage, assignable, record, owner, setOwner, due, setDue }} />}
            <ProcedureSteps {...{ kind, sections, steps, setSteps }} />
            <RecordFields {...{ fields, answers, setAnswers }} assigningOther={assigningOther && isSignatureForm} />
            <PrefillNote hidden={locked || Boolean(record)} {...{ fields, prefilled, answers }} />
            <RecordActions {...{ state, manage, record, assigningOther }} onSave={save} onDownload={download} />
          </fieldset>
        )}
        {error && <ActionFeedback error>{error}</ActionFeedback>}
      </FormCard>
      {record && locked && <ClosedRecord {...{ record, isSignatureForm, busy }} onDownload={download} />}
    </>
  );
}
