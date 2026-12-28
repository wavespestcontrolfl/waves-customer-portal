// admin-ui-standard: v1
// Staff > Team > Documents (owner 2026-12-24): what you still have to sign, then every policy, procedure and form, the same for
// the office and technicians. The office also writes them here and sees who has signed.
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { etDateString, etDatetimeLocalToISO, formatETDate } from '../../lib/timezone';
import { AdminMobileAction } from '../admin/AdminMobileActionSlot';
import { OpenRow, RowCard } from '../protocols/SheetRows';
import { ActionFeedback, Button, Input, SearchInput, UiSurface } from '../ui';
import DocumentEditor from './DocumentEditor';
import DocumentReader from './DocumentReader';
import { BackButton } from './FormParts';
import OnboardingStatus from './OnboardingStatus';
import PolicyValuesEditor from './PolicyValuesEditor';
import { dateLabel } from './common';
import useStaffRead from './useStaffRead';

const KINDS = [['policy', 'Policies'], ['procedure', 'Procedures'], ['form', 'Forms']];
const GROUP = 'mb-5 break-inside-avoid';
// It shows how a section starts. A document with [TO WRITE] left in it cannot be issued.
const STARTER = '## Purpose {#purpose}\n[TO WRITE: what this is for]\n\n## Steps {#steps}\n[TO WRITE: what to do]';
const emptyDraft = () => ({ key: '', kind: 'procedure', access: 'staff', source: { title: '', body: STARTER, metadata: { owner_role: null, review_on: null, citations: [], fields: [] } } });

// Each thing that did not load, once, with one Retry for all of it.
function ReadErrors({ reads }) {
  const failed = reads.filter(({ error }) => error);
  return [...new Set(failed.map(({ error }) => error))].map((text) => (
    <ActionFeedback key={text} error onRetry={() => failed.filter(({ error }) => error === text).forEach(({ retry }) => retry())}>{text}</ActionFeedback>
  ));
}

// What only the office acts on.
const officeNote = (item) => [
  !item.issued && 'Draft',
  item.staff_access === 'admin' && 'Admins only',
  item.review_on < etDateString() && 'Review overdue',
].filter(Boolean).join(', ');

function DocumentGroups({ documents, toSign, office, onOpen }) {
  // Found by the search too, and shown once: here, not again under its kind.
  const waiting = toSign.filter(({ document_id: id }) => documents.some((item) => item.id === id));
  const others = documents.filter((item) => !waiting.some(({ version_id: version }) => version === item.version_id));
  return (
    <div className="lg:columns-2 lg:gap-6">
      {waiting.length > 0 && (
        <RowCard title="To sign" className={GROUP}>
          {waiting.map(({ document_id: id, version_id: version, title, due_at: due }) => (
            <OpenRow key={id} name={title} note={due && `Due ${formatETDate(due, { month: 'short', day: 'numeric' })}`}
              action={<Button aria-label={`Sign ${title}`} onClick={() => onOpen(id, version)}>Sign</Button>} />
          ))}
        </RowCard>
      )}
      {KINDS.map(([kind, title]) => ({ title, rows: others.filter((item) => item.staff_kind === kind) })).filter(({ rows }) => rows.length).map(({ title, rows }) => (
        <RowCard key={title} title={title} className={GROUP}>
          {rows.map((item) => <OpenRow key={item.id} name={item.title} note={office && officeNote(item)} onOpen={() => onOpen(item.id, item.version_id)} />)}
        </RowCard>
      ))}
    </div>
  );
}

function OfficeRows({ at, onAt, onPanel }) {
  const [dated, setDated] = useState(false);
  return (
    <RowCard title="Office" className={GROUP}>
      <OpenRow name="Shared policy values" onOpen={() => onPanel('values')} />
      <OpenRow name="Uploaded files" onOpen={() => onPanel('uploads')} />
      <OpenRow name="In force on a date" expanded={dated} onOpen={() => setDated(!dated)}>
        <div className="px-4 pb-3"><Input data-swipe-free type="datetime-local" aria-label="In force on (Eastern)" value={at} onChange={(event) => onAt(event.target.value)} /></div>
      </OpenRow>
    </RowCard>
  );
}

function LibraryList({ reads: { list, toSign, profile }, filter: { search, at }, onFilter, office, reload, onOpen, onPanel, mobileActionTarget }) {
  const { data } = list;
  const create = () => onPanel({ draft: emptyDraft() });
  return (
    <>
      {office && (
        <AdminMobileAction target={mobileActionTarget} label="Document" aria-label="New document" onClick={create}>
          <div className="flex justify-end"><Button aria-label="New document" onClick={create}>+ Document</Button></div>
        </AdminMobileAction>
      )}
      <SearchInput aria-label="Search documents" className="min-h-12" value={search} onChange={(event) => onFilter({ search: event.target.value, at })} />
      {at && (
        <div className="flex items-center justify-between gap-3">
          <span>In force {dateLabel(etDatetimeLocalToISO(at))}</span>
          <Button onClick={() => onFilter({ search, at: '' })}>Clear</Button>
        </div>
      )}
      <ReadErrors reads={[profile, list, toSign]} />
      {!data && !list.error && <ActionFeedback>Loading</ActionFeedback>}
      {list.current && !data.documents.length && <ActionFeedback>{search ? 'No matches.' : 'No documents.'}</ActionFeedback>}
      {data && <DocumentGroups documents={data.documents} toSign={(!at && toSign.data?.documents) || []} office={office} onOpen={onOpen} />}
      {office && (
        <div className="lg:columns-2 lg:gap-6">
          <OnboardingStatus reload={reload} className={GROUP} />
          <OfficeRows at={at} onAt={(value) => onFilter({ search, at: value })} onPanel={onPanel} />
        </div>
      )}
    </>
  );
}

function OpenDocument({ detail, profile, office, onOpen, onPanel, onMessage, onSaved }) {
  const opened = detail.current && profile.data && detail.data;
  const revise = () => {
    const { document, version, versions: [latest] } = opened;
    if (version.id !== latest.id) onMessage(`Switch to the latest version (v${latest.number}) before creating a new revision.`);
    else onPanel({ draft: { id: document.id, base_version_id: latest.id, kind: document.staff_kind, source: { title: version.title, body: version.body, metadata: version.staff_metadata } } });
  };
  return (
    <>
      <div><BackButton onClick={() => onOpen(null)} /></div>
      <ReadErrors reads={[profile, detail]} />
      {!opened && !profile.error && !detail.error && <ActionFeedback>Loading</ActionFeedback>}
      {opened && (
        <DocumentReader key={opened.version.id} detail={opened} people={profile.data.people} selfId={profile.data.self_id} manage={office}
          onVersion={(version) => onOpen(opened.document.id, version)} onEdit={revise} onSaved={onSaved} />
      )}
    </>
  );
}

const pathOf = (id, query) => id && `/${encodeURIComponent(id)}?${new URLSearchParams(Object.entries(query).filter(([, value]) => value))}`;

/** `uploads` is the office's older uploaded files, shown from their own row. */
export default function StaffDocumentLibrary({ manage = false, uploads = null, mobileActionTarget }) {
  const [params, setParams] = useSearchParams();
  const id = params.get('document');
  const [filter, setFilter] = useState({ search: '', at: '' });
  const [panel, setPanel] = useState(null);
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  const profile = useStaffRead('/people');
  const list = useStaffRead(`/?${new URLSearchParams({ search: filter.search, ...(filter.at && { at: filter.at }) })}`, reload, 200);
  const toSign = useStaffRead('/onboarding', reload);
  const detail = useStaffRead(pathOf(id, { version: params.get('version'), at: filter.at }), reload);
  const office = manage && profile.data?.can_manage === true;
  const top = useRef(null);
  useEffect(() => { top.current.closest('.admin-main')?.scrollTo?.({ top: 0 }); }, [id, panel]);

  const show = (next) => { setPanel(next); setMessage(''); };
  const open = (document, version) => {
    show(null);
    setParams((had) => {
      const next = new URLSearchParams([...had].filter(([key]) => !['document', 'version'].includes(key)));
      if (document) next.set('document', document);
      if (version) next.set('version', version);
      return next;
    });
  };
  const saved = (text) => { setMessage(text); setReload((n) => n + 1); };
  const views = {
    draft: () => <DocumentEditor initial={panel.draft} onClose={() => show(null)} onSaved={(document, version) => { open(document, version); saved('Draft saved.'); }} />,
    values: () => <PolicyValuesEditor onClose={() => show(null)} onSaved={(text) => { show(null); saved(text); }} />,
    uploads: () => <><div><BackButton onClick={() => show(null)} /></div>{uploads}</>,
    document: () => <OpenDocument {...{ detail, profile, office }} onOpen={open} onPanel={show} onMessage={setMessage} onSaved={saved} />,
    list: () => <LibraryList reads={{ list, toSign, profile }} onFilter={setFilter} onOpen={open} onPanel={show} {...{ filter, office, reload, mobileActionTarget }} />,
  };
  const view = panel?.draft ? 'draft' : panel || (id ? 'document' : 'list');
  return (
    <UiSurface ref={top} density="comfortable" className="space-y-5 text-16 text-zinc-900" data-testid="staff-document-library">
      {message && <ActionFeedback>{message}</ActionFeedback>}
      {views[view]()}
    </UiSurface>
  );
}
