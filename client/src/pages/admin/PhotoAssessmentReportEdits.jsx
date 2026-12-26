import { useId, useState } from "react";
import {
  ActionFeedback,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Select,
  Textarea,
} from "../../components/ui";
import { adminFetch } from "../../lib/adminFetch";
import { CARD_EDITOR } from "./PhotoAssessmentCardFields";

// One of the assessment's POST routes. The server's own refusal is the error.
async function post(path, body) {
  const r = await adminFetch(path, { method: "POST", body });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Could not save (${r.status})`);
  return data;
}

// The summary on the report when staff have not reworded it. The box starts
// from it so staff reword instead of retype, and posting it back unchanged
// must not store it as staff wording (the server keeps staff wording even
// when the finding it was written around is hidden later).
const reportSummary = (edits, preview) => (edits.summary ? "" : preview?.summary || "");

function LawnFields({ edits, draft, setDraft, disabled }) {
  const groupId = useId();
  // One box per line on the report; `names` is every stored finding that line stands for.
  const show = (names, shown) => setDraft((current) => {
    const others = current.hidden_findings.filter((hidden) => !names.includes(hidden));
    return { ...current, hidden_findings: shown ? others : [...others, ...names] };
  });
  return (
    <>
      {edits.findings.length ? (
        <fieldset className="m-0 min-w-0 border-0 p-0 flex flex-col gap-1">
          <legend className="ui-label p-0 mb-1">Findings on the report</legend>
          {edits.findings.map((finding, index) => (
            <Checkbox
              key={finding.name}
              id={`${groupId}-${index}`}
              label={finding.label}
              checked={!finding.names.every((name) => draft.hidden_findings.includes(name))}
              disabled={disabled}
              onChange={(event) => show(finding.names, event.target.checked)}
            />
          ))}
          <div className="text-ui-caption text-ink-secondary">Uncheck a finding to hide it from the customer.</div>
        </fieldset>
      ) : null}
      <Field label="Summary" help={`${draft.summary.length} of ${edits.summary_max} characters. Clear the box to go back to the report's own summary.`}>
        <Textarea
          rows={6}
          maxLength={edits.summary_max}
          value={draft.summary}
          disabled={disabled}
          onChange={(event) => setDraft((current) => ({ ...current, summary: event.target.value }))}
        />
      </Field>
    </>
  );
}

function PestFields({ edits, draft, setDraft, disabled }) {
  return (
    <Field label="Pest on the report" help="Pick a pest only to correct the ID.">
      <Select value={draft.species_slug} disabled={disabled} onChange={(event) => setDraft({ species_slug: event.target.value })}>
        <option value="">ID from the photos</option>
        {edits.options.map((option) => <option key={option.slug} value={option.slug}>{option.label}</option>)}
      </Select>
    </Field>
  );
}

// What staff may edit, per report type (owner 2026-12-20: hide a finding,
// reword the summary, correct a pest ID; nothing else). `start` is the form
// on open, `body` is what the save posts; a blank value clears that edit.
const EDITORS = {
  lawn: {
    Fields: LawnFields,
    start: (edits, preview) => ({ hidden_findings: edits.hidden_findings, summary: edits.summary || reportSummary(edits, preview) }),
    body: (draft, edits, preview) => {
      const summary = draft.summary.trim();
      return { hidden_findings: draft.hidden_findings, summary: summary === reportSummary(edits, preview).trim() ? "" : summary };
    },
  },
  pest: {
    Fields: PestFields,
    start: (edits) => ({ species_slug: edits.species_slug || "" }),
    body: (draft) => draft,
  },
};

// Mounted new for each open, so the form starts from the edits on file.
function EditReportForm({ type, path, data, onClose, onSaved }) {
  // A lawn report made of photo cards has its own editor.
  const editor = data.edits.kind === "cards" ? CARD_EDITOR : EDITORS[type];
  const [draft, setDraft] = useState(() => editor.start(data.edits, data.customer_preview));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await post(`${path}/edits`, editor.body(draft, data.edits, data.customer_preview));
      onSaved();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={busy ? undefined : onClose}>
      <DialogHeader>
        <DialogTitle>Edit report</DialogTitle>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-4">
        <editor.Fields edits={data.edits} draft={draft} setDraft={setDraft} disabled={busy} />
        {error ? <ActionFeedback error>{error}</ActionFeedback> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button onClick={save} loading={busy}>Save</Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * Report-tab controls for the edits staff may make to a customer report. The
 * server names what is editable in `data.edits` (null for a type with no
 * customer report), and a report is editable exactly when it is releasable.
 *
 * A save changes the working draft only, which the preview below shows. The
 * customer's link keeps the copy released by the last Send report / Get link;
 * Update link releases the draft to that link and sends nothing.
 */
export function ReportEdits({ type, data, onChanged }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { assessment, edits } = data;
  if (!edits || assessment.can_release !== true) return null;

  const path = `/admin/photo-assessments/${type}/${assessment.id}`;
  const linkBehind = Boolean(edits.unreleased && assessment.report_url);
  const updateLink = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await post(`${path}/generate-link`);
      onChanged();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 pb-3">
      {/* On a phone one action fills the row and two share it equally. */}
      <div className="flex items-center gap-2">
        <Button className="flex-1 md:flex-none" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setEditing(true); }}>Edit</Button>
        {linkBehind ? <Button className="flex-1 md:flex-none" onClick={updateLink} loading={busy}>Update link</Button> : null}
      </div>
      {linkBehind ? <ActionFeedback>The customer&apos;s link still shows the report as last sent.</ActionFeedback> : null}
      {error ? <ActionFeedback error>{error}</ActionFeedback> : null}
      {editing ? (
        <EditReportForm
          type={type}
          path={path}
          data={data}
          onClose={() => setEditing(false)}
          onSaved={() => { setEditing(false); onChanged(); }}
        />
      ) : null}
    </div>
  );
}
