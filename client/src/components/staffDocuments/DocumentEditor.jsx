// admin-ui-standard: v1
// The office writes a document, or a new version of one. Save makes a draft of it, which is issued from its own page.
import { useState } from 'react';
import { formatETDateOnly } from '../../lib/timezone';
import useOfficeList from '../../pages/admin/followUps/useOfficeList';
import { adminFetch } from '../../utils/admin-fetch';
import { OpenRow, TakeOff } from '../protocols/SheetRows';
import { ActionFeedback, Button, Field, Input, Select, Textarea } from '../ui';
import { CitationSheet, FieldSheet } from './DraftSheets';
import { FormCard, FormPage, ListSection, useSave } from './FormParts';
import { request } from './common';
import { FIELD_KINDS, kindOf, putCitation, putField, sectionsOf, slugOf } from './draftParts';

const askUploads = () => adminFetch('/admin/timetracking/documents?technicianId=company');
const noUploads = async () => ({ documents: [] });

// Only a form has fields. Some can be left from before its type was changed.
const bodyOf = (draft) => ({ ...draft, source: { ...draft.source, metadata: { ...draft.source.metadata, fields: draft.kind === 'form' ? draft.source.metadata.fields : [] } } });
const without = (list, at) => list.filter((_, i) => i !== at);

// What is asked only once: a new version keeps its document's key, type and readers.
function NewDocumentBoxes({ draft, uploads, onChange }) {
  const typed = (key) => ({ value: draft[key], onChange: (event) => onChange({ [key]: event.target.value }) });
  const files = uploads.data?.documents || [];
  return (
    <>
      <Field label="Document key"><Input {...typed('key')} maxLength={80} autoCapitalize="none" autoComplete="off" spellCheck={false} required /></Field>
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="Type">
          <Select {...typed('kind')}>
            <option value="policy">Policy, to sign</option>
            <option value="procedure">Procedure, a checklist</option>
            <option value="form">Form, to fill in</option>
          </Select>
        </Field>
        <Field label="Who can read it">
          <Select {...typed('access')}>
            <option value="staff">All staff</option>
            <option value="admin">Admins</option>
          </Select>
        </Field>
      </div>
      {uploads.failed && <ActionFeedback error onRetry={uploads.read}>The uploaded files did not load.</ActionFeedback>}
      {files.length > 0 && (
        <Field label="Uploaded original">
          <Select value={draft.legacy_company_document_id || ''} onChange={(event) => onChange({ legacy_company_document_id: event.target.value || null })}>
            <option value="">None</option>
            {files.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
          </Select>
        </Field>
      )}
    </>
  );
}

function Citations({ citations, sections, onOpen, onChange }) {
  const sectionOf = ({ anchor }) => sections.find(({ id }) => id === anchor)?.name || 'Section missing';
  return (
    <ListSection title="Citations" addLabel="Add citation" onAdd={() => onOpen(citations.length)}>
      {citations.map((citation, i) => (
        <OpenRow key={i} name={citation.label} note={`${sectionOf(citation)}, review ${formatETDateOnly(citation.review_on, { month: 'short', day: 'numeric', year: 'numeric' })}`}
          onOpen={() => onOpen(i)} action={<TakeOff label={`Remove ${citation.label}`} onClick={() => onChange(without(citations, i))} />} />
      ))}
    </ListSection>
  );
}

function RecordFields({ fields, onOpen, onChange }) {
  return (
    <ListSection title="Fields" addLabel="Add field" onAdd={() => onOpen(fields.length)}>
      {fields.map((field, i) => (
        <OpenRow key={field.id} name={field.label} note={[FIELD_KINDS[kindOf(field)], field.required && 'required'].filter(Boolean).join(', ')}
          onOpen={() => onOpen(i)} action={<TakeOff label={`Remove ${field.label}`} onClick={() => onChange(without(fields, i))} />} />
      ))}
    </ListSection>
  );
}

/** `initial` is an empty draft, or the last version of a document with its `id` and `base_version_id`. */
export default function DocumentEditor({ initial, onSaved, onClose }) {
  const [draft, setDraft] = useState(initial);
  const [opened, setOpened] = useState(null); // { list, at }: the citation or the field in a pop-up
  const { busy, failed, save } = useSave();
  const uploads = useOfficeList(initial.id ? noUploads : askUploads);
  const { title, body, metadata } = draft.source;
  const { citations, fields } = metadata;
  const sections = sectionsOf(body);
  const changed = JSON.stringify(draft) !== JSON.stringify(initial);

  const change = (some) => setDraft((had) => ({ ...had, ...some }));
  const changeSource = (some) => setDraft((had) => ({ ...had, source: { ...had.source, ...some } }));
  const changeMetadata = (some) => setDraft((had) => ({ ...had, source: { ...had.source, metadata: { ...had.source.metadata, ...some } } }));
  // The key of a new document follows its title until somebody types their own.
  const changeTitle = (next) => { changeSource({ title: next }); if (draft.key === slugOf(title)) change({ key: slugOf(next) }); };
  const open = (list) => (at) => setOpened({ list, at });
  const put = (some) => { changeMetadata(some); setOpened(null); };

  return (
    <FormPage changed={changed} busy={busy} onClose={onClose}>
      <form onSubmit={(event) => { event.preventDefault(); void save(() => request('/drafts', bodyOf(draft)), ({ document, version }) => onSaved(document.id, version.id)); }}>
        <fieldset disabled={busy} className="m-0 min-w-0 space-y-5 border-0 p-0">
          <FormCard title={initial.id ? 'New version' : 'New document'}>
            <Field label="Title"><Input value={title} onChange={(event) => changeTitle(event.target.value)} maxLength={180} required /></Field>
            {!initial.id && <NewDocumentBoxes draft={draft} uploads={uploads} onChange={change} />}
            <div className="grid gap-4 md:grid-cols-2">
              <Field label="Owner role"><Input value={metadata.owner_role || ''} onChange={(event) => changeMetadata({ owner_role: event.target.value || null })} maxLength={120} /></Field>
              <Field label="Next review"><Input type="date" value={metadata.review_on?.slice(0, 10) || ''} onChange={(event) => changeMetadata({ review_on: event.target.value || null })} /></Field>
            </div>
            <Field label="Text"><Textarea rows={18} value={body} onChange={(event) => changeSource({ body: event.target.value })} required /></Field>
          </FormCard>
          <Citations citations={citations} sections={sections} onOpen={open('citations')} onChange={(next) => changeMetadata({ citations: next })} />
          {draft.kind === 'form' && <RecordFields fields={fields} onOpen={open('fields')} onChange={(next) => changeMetadata({ fields: next })} />}
          {failed && <ActionFeedback error>{failed}</ActionFeedback>}
          <Button type="submit" className="w-full" loading={busy} disabled={!changed}>Save</Button>
        </fieldset>
      </form>
      {opened?.list === 'citations' && <CitationSheet citation={citations[opened.at]} sections={sections} onClose={() => setOpened(null)}
        onPut={(citation) => put({ citations: putCitation(citations, opened.at, citation) })} />}
      {opened?.list === 'fields' && <FieldSheet fields={fields} at={opened.at} onClose={() => setOpened(null)}
        onPut={(field) => put({ fields: putField(fields, opened.at, field) })} />}
    </FormPage>
  );
}
