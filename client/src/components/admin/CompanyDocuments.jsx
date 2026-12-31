// admin-ui-standard: v1
import { useCallback, useEffect, useMemo, useState } from 'react';
import useStaffDocumentsAvailable from '../../hooks/useStaffDocumentsAvailable';
import { formatETDateOnly } from '../../lib/timezone';
import { adminFetch, errMessage } from '../../pages/admin/staff/staffShared';
import useStaffRead from '../staffDocuments/useStaffRead';
import { onboardingLink } from '../staffDocuments/OnboardingCard';
import { ActionFeedback, Button, SearchInput, buttonStyles } from '../ui';

// Quick Links > Company documents, for an admin login only (owner 2026-12-28). It keeps nothing of its own: it lists
// what Staff > Documents holds, the uploaded files and the written policies, procedures and forms. The server gives
// uploaded files to an admin only. Opening one never puts anything in a message.
const STAFF_DOCUMENTS = '/admin/timetracking?tab=documents';
const OTHER = 'Other company files';
// [title, upload categories, written kinds, shown when empty]
const GROUPS = [
  ['Licenses', ['license', 'certification'], [], true],
  ['Insurance', ['insurance'], [], true],
  ['SOPs', ['sop'], ['procedure'], true],
  ['Employee documents', ['hr', 'onboarding', 'offer_letter', 'policy', 'w4', 'i9'], ['policy', 'form'], true],
  [OTHER, [], [], false],
];
const EMPTY = { Licenses: 'No licenses yet.', Insurance: 'No insurance files yet.', SOPs: 'No SOPs yet.', 'Employee documents': 'No employee documents yet.' };
const groupOf = (index, value) => (GROUPS.find((group) => group[index].includes(value)) || [OTHER])[0];

const uploadRow = (doc) => ({
  key: `file-${doc.id}`, id: doc.id, title: doc.title, group: groupOf(1, doc.category),
  note: [doc.technician_name, doc.expiration_date && `Expires ${formatETDateOnly(doc.expiration_date, { month: 'short', day: 'numeric', year: 'numeric' })}`].filter(Boolean).join(' · '),
});
const writtenRow = (doc) => ({
  key: `written-${doc.id}`, title: doc.title, group: groupOf(2, doc.staff_kind), note: '',
  href: onboardingLink({ document_id: doc.id, version_id: doc.version_id }),
});

const matches = (row, query) => {
  const words = `${row.title} ${row.group} ${row.note}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((term) => words.includes(term));
};

function useUploads() {
  const [state, setState] = useState({ docs: null, failed: false });
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    adminFetch('/admin/timetracking/documents')
      .then((data) => live && setState({ docs: data.documents || [], failed: false }))
      .catch(() => live && setState({ docs: null, failed: true }));
    return () => { live = false; };
  }, [round]);
  const retry = useCallback(() => { setState({ docs: null, failed: false }); setRound((n) => n + 1); }, []);
  return { ...state, retry };
}

// The tab opens with the tap, so a phone does not block it while the file's address is on its way.
async function openUpload(id) {
  const tab = window.open('', '_blank');
  if (tab) tab.opener = null;
  try {
    const { url } = await adminFetch(`/admin/timetracking/documents/${id}/download`);
    if (tab) tab.location.assign(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  } catch (error) {
    tab?.close();
    throw error;
  }
}

function DocumentRow({ row, busy, onOpen }) {
  return (
    <li className="flex min-h-14 items-center justify-between gap-3 py-1.5">
      <span className="min-w-0 flex-1">
        <span className="block text-ui-body font-medium text-zinc-900 [overflow-wrap:anywhere]">{row.title}</span>
        {row.note && <span className="block text-ui-caption text-ink-secondary">{row.note}</span>}
      </span>
      {row.href
        ? <a className={buttonStyles({ className: 'shrink-0 no-underline' })} href={row.href} target="_blank" rel="noopener noreferrer" aria-label={`Open ${row.title}`}>Open</a>
        : <Button className="shrink-0" disabled={busy !== null} aria-label={`Open ${row.title}`} onClick={() => onOpen(row)}>{busy === row.id ? 'Opening…' : 'Open'}</Button>}
    </li>
  );
}

function DocumentGroup({ title, rows, busy, onOpen }) {
  return (
    <section aria-label={title}>
      <h3 className="m-0 text-ui-label font-medium text-ink-secondary">{title}</h3>
      {rows.length
        ? <ul className="m-0 list-none divide-y divide-zinc-200 p-0">{rows.map((row) => <DocumentRow key={row.key} row={row} busy={busy} onOpen={onOpen} />)}</ul>
        : <p className="m-0 py-2 text-ui-body text-ink-secondary">{EMPTY[title]}</p>}
    </section>
  );
}

export default function CompanyDocuments() {
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(null);
  const [openError, setOpenError] = useState('');
  const uploads = useUploads();
  const available = useStaffDocumentsAvailable();
  const written = useStaffRead(available ? '/' : '');
  const search = query.trim();

  const groups = useMemo(() => {
    const rows = [...(uploads.docs || []).map(uploadRow), ...(written.data?.documents || []).map(writtenRow)]
      .filter((row) => !search || matches(row, search));
    return GROUPS.map(([title, , , always]) => ({ title, always, rows: rows.filter((row) => row.group === title) }))
      .filter((group) => group.rows.length || (group.always && !search));
  }, [uploads.docs, written.data, search]);

  const failed = uploads.failed || Boolean(written.error);
  const loading = !failed && (!uploads.docs || available === null || (available && !written.data));
  const retry = () => { if (uploads.failed) uploads.retry(); if (written.error) written.retry(); };
  const open = async (row) => {
    setBusy(row.id);
    setOpenError('');
    try { await openUpload(row.id); } catch (error) { setOpenError(`Could not open ${row.title}: ${errMessage(error)}`); }
    setBusy(null);
  };

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="m-0 text-16 font-semibold text-zinc-900">Company documents</h2>
        <a className={buttonStyles({ className: 'no-underline' })} href={STAFF_DOCUMENTS} target="_blank" rel="noopener noreferrer">Add or edit</a>
      </div>
      <SearchInput aria-label="Search company documents" value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" />
      {openError && <ActionFeedback error>{openError}</ActionFeedback>}
      {failed && <ActionFeedback error onRetry={retry}>Could not load every document.</ActionFeedback>}
      {loading && <p role="status" className="m-0 text-ui-body text-ink-secondary">Loading documents…</p>}
      {!loading && !failed && search && !groups.length && <p className="m-0 text-ui-body text-ink-secondary">No documents match.</p>}
      {!loading && groups.filter((group) => group.rows.length || !failed).map((group) => <DocumentGroup key={group.title} {...group} busy={busy} onOpen={open} />)}
    </div>
  );
}
