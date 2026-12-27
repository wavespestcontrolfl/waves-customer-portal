// admin-ui-standard: v1
// One staff document, opened: its PDF, the document itself, and below it what this person does with it, sign it or keep a record.
import { useEffect, useRef, useState } from 'react';
import { FieldDocumentBody, FieldFooter, FieldMasthead, FieldTitle } from '../FieldDocument';
import { etDatetimeLocalValue } from '../../lib/timezone';
import SheetRows, { OpenRow, RowCard } from '../protocols/SheetRows';
import { ActionFeedback, Button, Checkbox, Field, Input, Select, Switch, cn } from '../ui';
import DocumentRecord from './DocumentRecord';
import { FormCard, SignatureName } from './FormParts';
import { dateLabel, downloadPdfBlob, request, reviewLabel, signedNameValid } from './common';
import './document-reader.css';

const inFiveMinutes = () => etDatetimeLocalValue(new Date(Date.now() + 5 * 60000));

/** The wording a draft would be issued with at the chosen time. Another time, or Refresh, asks for it again; `preview` is only ever
 *  the answer to the last question. */
function useIssuePreview(documentId, versionId, needed) {
  const [effective, setEffective] = useState(inFiveMinutes);
  const [turn, setTurn] = useState(0);
  const [answer, setAnswer] = useState({});
  const chosen = useRef(false);
  useEffect(() => {
    if (!needed) return undefined;
    const controller = new AbortController();
    const asked = { effective, turn };
    request(`/${documentId}/preview`, { version_id: versionId, effective_at: effective }, controller.signal)
      .then((preview) => { if (!controller.signal.aborted) setAnswer({ ...asked, preview }); })
      .catch((failure) => { if (!controller.signal.aborted) setAnswer({ ...asked, error: failure.message }); });
    return () => controller.abort();
  }, [documentId, versionId, needed, effective, turn]);
  const current = needed && answer.effective === effective && answer.turn === turn ? answer : {};
  return {
    effective, preview: current.preview, error: current.error,
    change: (value) => { chosen.current = true; setEffective(value); },
    refresh: () => { if (!chosen.current) setEffective(inFiveMinutes()); setTurn((n) => n + 1); },
  };
}

// A link to a clause (#pto-accrual) opens it: the clauses of a procedure are closed until they are tapped.
function useClauseLink(versionId) {
  useEffect(() => {
    const reveal = () => {
      const hash = window.location.hash.slice(1);
      if (!hash) return;
      let id = hash;
      try { id = decodeURIComponent(hash); } catch { /* a malformed address is read as it stands */ }
      const clause = globalThis.document.getElementById(id);
      if (clause?.tagName === 'DETAILS') clause.open = true;
      clause?.scrollIntoView({ block: 'start' });
    };
    reveal();
    window.addEventListener('hashchange', reveal);
    return () => window.removeEventListener('hashchange', reveal);
  }, [versionId]);
}

// One request at a time. What went wrong is said where the button is: `above` the document or `below` it.
function useAct() {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState({});
  const act = async (place, fn) => {
    setBusy(true); setFailed({});
    try { await fn(); }
    catch (failure) { setFailed({ [place]: failure.message }); }
    finally { setBusy(false); }
  };
  return { busy, failed, act };
}

function TopActions({ manage, busy, unready, onDownload, onEdit }) {
  return (
    <div className="flex gap-2 md:justify-end">
      <Button className="flex-1 md:flex-none" disabled={busy || unready} onClick={onDownload}>PDF</Button>
      {manage && <Button className="flex-1 md:flex-none" disabled={busy} onClick={onEdit}>Revise</Button>}
    </div>
  );
}

function ReadOnly({ inForce, onVersion }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span>This version is read-only.</span>
      {inForce && <Button aria-label="Current version" onClick={() => onVersion(inForce)}>Current</Button>}
    </div>
  );
}

function SectionLinks({ sections, className }) {
  return (
    <nav aria-label="Sections" className={cn('flex px-4', className)}>
      {sections.map(({ id, number, title }) => <a key={id} href={`#${id}`} className="inline-flex min-h-11 items-center text-zinc-900 underline underline-offset-2 u-focus-ring">{number}. {title}</a>)}
    </nav>
  );
}

// Up to eight sections are links right away. A longer list would push the document off the screen, so one row opens it.
function SectionRow({ sections }) {
  const [listed, setListed] = useState(false);
  if (sections.length <= 8) {
    return <li className="border-t border-hairline border-zinc-200 py-1 first:border-t-0"><SectionLinks sections={sections} className="flex-wrap gap-x-4" /></li>;
  }
  return <OpenRow name="Sections" expanded={listed} onOpen={() => setListed(!listed)}><SectionLinks sections={sections} className="flex-col pb-2" /></OpenRow>;
}

function DocumentRows({ document, version, versions, sections, manage, busy, onVersion, onRequired }) {
  return (
    <RowCard>
      {versions.length > 1 && (
        <li className="px-4 py-3">
          <Field label="Version"><Select value={version.id} onChange={(event) => onVersion(event.target.value)}>
            {versions.map((item) => <option key={item.id} value={item.id}>v{item.number}, {item.issued ? dateLabel(item.effective_at) : 'Draft'}</option>)}
          </Select></Field>
        </li>
      )}
      <SectionRow sections={sections} />
      {manage && <OpenRow name="Required at onboarding"
        action={<Switch aria-label="Required at onboarding" disabled={busy} checked={document.onboarding_required === true} onChange={onRequired} />} />}
    </RowCard>
  );
}

function IssueForm({ version, issue, blocked, busy, onIssue }) {
  const { effective, change, refresh, preview, error } = issue;
  // The approval is for the wording on the screen: another preview needs its own.
  const [approved, setApproved] = useState(null);
  const ready = Boolean(preview) && !busy;
  return (
    <FormCard title="Issue" onSubmit={() => onIssue(preview)}>
      <Field label="Effective date and time (Eastern)"><Input type="datetime-local" required disabled={busy} value={effective} onChange={(event) => change(event.target.value)} /></Field>
      {error && <ActionFeedback error onRetry={refresh}>{error}</ActionFeedback>}
      {!error && !preview && <ActionFeedback>Loading the wording for this date</ActionFeedback>}
      <Checkbox id="issue-approved" label="I reviewed the wording, authority, owner, citations and next-review date." required disabled={!ready}
        checked={ready && approved === preview} onChange={(event) => setApproved(event.target.checked ? preview : null)} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" aria-label={`Issue version ${version.version_number}`} disabled={!ready || approved !== preview || blocked}>Issue</Button>
        <Button disabled={busy} onClick={refresh}>Refresh</Button>
      </div>
    </FormCard>
  );
}

function SignForm({ version, statement, busy, onSign }) {
  const [name, setName] = useState('');
  const [accepted, setAccepted] = useState(false);
  return (
    <FormCard title="Sign" onSubmit={() => onSign(name.trim(), accepted)}>
      <p className="m-0">{statement}</p>
      <SignatureName label="Full name" required maxLength={180} value={name} onChange={setName} />
      <Checkbox id="sign-accepted" label={`I acknowledge version ${version.version_number} shown above.`} required checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
      <div><Button type="submit" disabled={busy || !accepted || !signedNameValid(name)}>Sign</Button></div>
    </FormCard>
  );
}

// Who has signed this version. The office sees everyone, a technician only their own signature.
function Signatures({ acknowledgments, busy, onDownload }) {
  if (!acknowledgments.length) return null;
  const note = ({ technician_name: person, signed_name: signed, acknowledged_at: at }) => [person && person !== signed && `Signed as ${signed}`, dateLabel(at)].filter(Boolean).join(', ');
  return (
    <RowCard title="Signed">
      {acknowledgments.map((row) => {
        const name = row.technician_name || row.signed_name;
        return <OpenRow key={row.id} name={name} note={note(row)} action={<Button aria-label={`Signed PDF, ${name}`} disabled={busy} onClick={() => onDownload(row)}>PDF</Button>} />;
      })}
    </RowCard>
  );
}

function RenderedSections({ document, rendered }) {
  return rendered.sections.map(section => {
    const content = (
      <div className="staff-document-reader-prose">
        <div dangerouslySetInnerHTML={{ __html: section.html }} />
        {rendered.metadata.citations.filter(citation => citation.anchor === section.id).map(citation => (
          <p className="staff-document-reader-citation" key={`${citation.url}-${citation.anchor}`}>
            <a href={citation.url} target="_blank" rel="noopener noreferrer">{citation.label}</a><br />
            Verified {citation.verified_on.slice(0, 10)} · Review {citation.review_on.slice(0, 10)}
          </p>
        ))}
      </div>
    );
    return document.staff_kind === 'procedure'
      ? <details id={section.id} key={section.id} className="staff-document-reader-section"><summary className="field-section-heading">{section.number}. {section.title}</summary>{content}</details>
      : <section id={section.id} key={section.id} className="staff-document-reader-section"><h2 className="field-section-heading">{section.number}. {section.title}</h2>{content}</section>;
  });
}

function Paper({ document, version, rendered }) {
  const hash = version.content_hash;
  return (
    <FieldDocumentBody className="staff-document-reader-body">
      <FieldMasthead variant="staff" />
      <FieldTitle
        eyebrow={`${document.staff_kind} · v${version.version_number} · ${hash ? 'Issued' : 'Draft — not issued'}`}
        title={rendered.title}
        subtitle={`Owner role: ${rendered.metadata.owner_role || 'Unassigned'} · Next review: ${reviewLabel(rendered.metadata.review_on)}`}
        reference={`Effective: ${dateLabel(version.effective_at)} (Eastern)`}
      />
      <RenderedSections document={document} rendered={rendered} />
      <FieldFooter label={hash ? `SHA-256: ${hash}` : 'Draft — no issued hash'} />
    </FieldDocumentBody>
  );
}

// What an issued version takes: a signature for a policy, a record for the rest. One not in force only shows what it has.
function IssuedActions({ detail, open, people, selfId, manage, busy, act, download, onSaved }) {
  const { document, version, rendered, acknowledgments } = detail;
  if (document.staff_kind !== 'policy') return <DocumentRecord key={version.id} {...{ detail, people, selfId, manage, onSaved }} canWrite={open} />;
  const mine = acknowledgments.filter((row) => row.technician_id === selfId);
  const sign = (name, accepted) => act(async () => {
    await request(`/versions/${version.id}/acknowledge`, { content_hash: version.content_hash, signed_name: name, accepted });
    onSaved('Your acknowledgment was saved for this version.');
  });
  return (
    <>
      {open && !mine.length && <SignForm version={version} statement={rendered.acknowledgment_statement} busy={busy} onSign={sign} />}
      <Signatures acknowledgments={manage ? acknowledgments : mine} busy={busy} onDownload={(row) => act(() => download(row))} />
    </>
  );
}

export default function DocumentReader({ detail, people, selfId, manage, onVersion, onEdit, onSaved }) {
  const { document, version, versions, current_version_id: inForce } = detail;
  const issued = Boolean(version.content_hash);
  const open = issued && inForce === version.id;
  const { busy, failed, act } = useAct();
  const draft = manage && !issued;
  const issue = useIssuePreview(document.id, version.id, draft);
  const rendered = issue.preview?.rendered || detail.rendered;
  const blockers = [...(rendered.unresolved || []), ...(rendered.table_issues || [])];
  useClauseLink(version.id);

  const actBelow = (fn) => act('below', fn);
  const setRequired = (required) => act('above', async () => { await request(`/${document.id}/onboarding-required`, { required }); onSaved(required ? 'Required at onboarding.' : 'No longer required at onboarding.'); });
  async function download(signature) {
    const query = new URLSearchParams({ version: version.id });
    if (signature) query.set('acknowledgment', signature.id);
    if (draft) { query.set('effective_at', issue.effective); query.set('preview_hash', issue.preview.preview_hash); }
    const blob = await request(`/${document.id}/pdf?${query}`);
    const signed = signature ? `-acknowledged-${String(signature.id).replace(/[^a-z0-9-]+/gi, '').slice(0, 8)}` : '';
    await downloadPdfBlob(blob, `${document.template_key}-v${version.version_number}${signed}.pdf`);
  }
  const publish = (preview) => actBelow(async () => { await request(`/${document.id}/issue`, { version_id: version.id, effective_at: issue.effective, preview_hash: preview.preview_hash }); onSaved('Document issued.'); });

  return (
    <article className="staff-document-reader">
      <div className="waves-field-no-print space-y-5">
        <TopActions {...{ manage, busy, onEdit }} unready={draft && !issue.preview} onDownload={() => act('above', () => download())} />
        {failed.above && <ActionFeedback error>{failed.above}</ActionFeedback>}
        {issued && !open && <ReadOnly {...{ inForce, onVersion }} />}
        <DocumentRows {...{ document, version, versions, manage, busy, onVersion }} sections={rendered.sections} onRequired={setRequired} />
        <SheetRows title="Decide before issuing" lines={blockers} />
      </div>
      <Paper {...{ document, version, rendered }} />
      <div className="waves-field-no-print space-y-5">
        {draft && <IssueForm version={version} issue={issue} blocked={blockers.length > 0} busy={busy} onIssue={publish} />}
        {issued && <IssuedActions {...{ detail, open, people, selfId, manage, busy, download, onSaved }} act={actBelow} />}
        {failed.below && <ActionFeedback error>{failed.below}</ActionFeedback>}
      </div>
    </article>
  );
}
