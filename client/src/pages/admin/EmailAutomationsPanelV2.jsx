// admin-ui-standard: v1
// client/src/pages/admin/EmailAutomationsPanelV2.jsx
// Automations v2 — in-house SendGrid-backed automation sequences.
// Endpoints:
//   GET    /admin/automations/templates
//   GET    /admin/automations/templates/:key
//   PUT    /admin/automations/templates/:key
//   POST   /admin/automations/templates/:key/steps
//   PUT    /admin/automations/steps/:id
//   DELETE /admin/automations/steps/:id
//   POST   /admin/automations/draft-ai
//   POST   /admin/automations/templates/:key/test
//   POST   /admin/automations/templates/:key/trigger
//   GET    /admin/automations/enrollments
//
// Audit focus:
// - draft-ai: Claude-backed step-content generator. Single-flight on
//   the operator's "draft" button; cost-cap guard (don't loop).
// - test vs trigger: /test sends to the operator's own email only;
//   /trigger fires the real sequence at customers. Confirm the UI
//   wiring can NEVER swap the two — a "test" button that secretly
//   hits /trigger is a fan-out incident.
// - DELETE step: must require explicit confirmation; deleting a
//   step in an active sequence is destructive and customers in flight
//   will skip it silently.
// - Enrollments view: GET /enrollments may surface PII (customer
//   email + sequence state). Confirm there's no public exposure
//   path and that the operator-only auth middleware fires.
// - SendGrid template variables: substitution happens server-side
//   from a JSON payload. Watch for any unescaped HTML rendering on
//   the preview side that could XSS the operator from a malformed
//   template body.
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { SearchInput } from "../../components/ui/SearchInput";
import { renderWithDidYouMean } from "../../components/admin/DidYouMean";
import { useState, useEffect, useCallback, useRef } from "react";
import { ActionFeedback, Dialog, DialogHeader, DialogTitle, DialogBody, DialogFooter, Button, Card, Checkbox, Field, Input, Select, Switch, Textarea, UiSurface, cn } from "../../components/ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
    return data;
  });
}

// Switching a sequence back on sends every step that came due while it was off,
// on the next one-minute tick (automation-runner.js processDueSteps).
const turnOnQuestion = (name, waiting) =>
  `Turn on ${name}? ${waiting} ${waiting === 1 ? "person is" : "people are"} partway through it. Steps already due start sending within a minute.`;

// What a test send did, from the server's answer for each step: sent, could
// not be sent, or left out because the step has no content.
function testSendAnswer(results = [], toEmail) {
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const sent = results.filter((r) => r.sent).length;
  const failed = results.filter((r) => r.sent === false).length;
  const empty = results.filter((r) => r.skipped).length;
  const parts = [sent ? `Sent ${count(sent, "test email", "test emails")} to ${toEmail}.` : "Nothing was sent."];
  if (failed) parts.push(`${count(failed, "step", "steps")} could not be sent.`);
  if (empty) parts.push(`${count(empty, "step has", "steps have")} no content yet.`);
  return { text: parts.join(" "), error: failed > 0 || sent === 0 };
}

// What a row says under its name: only what needs a look, or who is in it.
function rowNote(t) {
  if (t.step_count === 0) return { text: "No steps", alert: true };
  if (!t.has_local_content) return { text: "Nothing to send yet", alert: true };
  const waiting = t.enrollment_counts?.active || 0;
  return waiting > 0 ? { text: `${waiting} ${waiting === 1 ? "person" : "people"} partway through` } : null;
}

// One sequence: its name, Send and Edit, then the switch. On a phone the switch sits beside the
// name and the two buttons share the line under it. Every part has its own place in the grid, so
// the switch and Edit line up down the list whether or not a row has Send.
// Send is offered only when the sequence is on and has something to send.
function AutomationRow({ template: t, onToggle, onSend, onEdit }) {
  const note = rowNote(t);
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-b border-hairline border-zinc-200 px-4 py-3 last:border-b-0 md:grid-cols-[minmax(0,1fr)_auto_auto]">
      <div className="col-start-1 row-start-1 min-w-0">
        <div className="text-14 font-medium text-zinc-900">{t.name}</div>
        {note && <div className={cn("text-14", note.alert ? "text-alert-fg" : "text-ink-secondary")}>{note.text}</div>}
      </div>
      <div className="col-span-full row-start-2 flex gap-2 [&>*]:flex-1 md:col-start-2 md:col-end-3 md:row-start-1 md:[&>*]:flex-none">
        {t.enabled && t.has_local_content && <Button onClick={() => onSend(t)}>Send</Button>}
        <Button variant="row" onClick={() => onEdit(t.key)}>Edit</Button>
      </div>
      <Switch aria-label={t.name} checked={!!t.enabled} onChange={() => onToggle(t)} className="col-start-2 row-start-1 md:col-start-3" />
    </li>
  );
}

export default function EmailAutomationsPanelV2() {
  const [templates, setTemplates] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [selectedKey, setSelectedKey] = useState(null);
  const [sendTemplate, setSendTemplate] = useState(null);
  const [toast, setToast] = useState("");
  // A yes counts only for the list it was asked about.
  const { ask, dialog } = useAdminDialogs(templates.map((t) => `${t.key}:${!!t.enabled}:${t.enrollment_counts?.active || 0}`).join("|"));

  const load = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    adminFetch("/admin/automations/templates")
      .then((d) => setTemplates(d.templates || []))
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const toggleEnabled = async (tpl) => {
    const waiting = tpl.enrollment_counts?.active || 0;
    setToast("");
    if (!tpl.enabled && waiting > 0) {
      const yes = await ask(turnOnQuestion(tpl.name, waiting), { confirmLabel: "Turn on" });
      if (yes === null) setToast("The list changed while you were asked. Nothing was turned on.");
      if (!yes) return;
    }
    try {
      await adminFetch(`/admin/automations/templates/${tpl.key}`, {
        method: "PUT",
        body: JSON.stringify({ enabled: !tpl.enabled }),
      });
      load();
    } catch {
      setToast(`Could not turn ${tpl.name} ${tpl.enabled ? "off" : "on"}. Try again.`);
    }
  };

  // UiSurface supplies the documented comfortable density (14px controls,
  // badges and switches) to this panel and to the dialogs it portals.
  return (
    <UiSurface density="comfortable" className="space-y-4">
      {dialog}
      {toast && <ActionFeedback error>{toast}</ActionFeedback>}
      {loadError && <ActionFeedback error onRetry={load}>Could not load automations.</ActionFeedback>}
      {loading && !templates.length && (
        <div role="status" className="text-14 text-ink-secondary p-6 text-center">
          Loading…
        </div>
      )}
      {templates.length > 0 && (
        <Card className="p-0 overflow-hidden">
          <ul className="m-0 list-none p-0">
            {templates.map((t) => (
              <AutomationRow key={t.key} template={t} onToggle={toggleEnabled} onSend={setSendTemplate} onEdit={setSelectedKey} />
            ))}
          </ul>
        </Card>
      )}
      {selectedKey && (
        <TemplateEditorModal
          templateKey={selectedKey}
          onClose={() => setSelectedKey(null)}
          onSaved={load}
        />
      )}
      {sendTemplate && (
        <SendAutomationModal
          template={sendTemplate}
          onClose={() => setSendTemplate(null)}
          onSent={load}
        />
      )}
    </UiSurface>
  );
}

const SEGMENT_SCOPE_OPTIONS = [
  { value: "customers", label: "All active customers" },
  { value: "program", label: "Program (WaveGuard) customers" },
];
const SEGMENT_LOCATION_OPTIONS = [
  { value: "", label: "All locations" },
  { value: "bradenton", label: "Bradenton / Lakewood Ranch" },
  { value: "parrish", label: "Parrish" },
  { value: "sarasota", label: "Sarasota" },
  { value: "venice", label: "Venice" },
];

// ── Manual send modal — one customer (search by name) or a whole segment
//    (preview count → explicit confirm; built for announcement automations
//    like Pricing Update). The server responds with exactly what happened.
function CustomerSearchNote({ results }) {
  if (!results) return <div role="alert" className="text-14 text-alert-fg">Customers could not be searched. Change the text to try again.</div>;
  return results.length === 0 && <div className="text-14 text-ink-secondary">No customers found.</div>;
}

function SendAutomationModal({ template, onClose, onSent }) {
  const [mode, setMode] = useState("single");
  const [search, setSearch] = useState("");
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState(null);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState(null);
  // Segment mode
  const [scope, setScope] = useState("customers");
  const [locationId, setLocationId] = useState("");
  const [preview, setPreview] = useState(null); // { count, overCap }
  const [previewing, setPreviewing] = useState(false);
  // Monotonic preview-request id: a segment change bumps it, so a preview
  // response that resolves AFTER the operator switched scope/location is
  // dropped instead of arming the confirm button against the wrong segment
  // (the server's count check can't catch two segments with the same count).
  const previewSeq = useRef(0);

  // Any segment change invalidates the previewed count — the confirm button
  // only arms against the number the operator just saw.
  useEffect(() => {
    previewSeq.current += 1;
    setPreview(null);
    setResult(null);
    setPreviewing(false);
  }, [scope, locationId, mode]);

  const runPreview = async () => {
    if (previewing) return;
    const requestId = ++previewSeq.current;
    setPreviewing(true);
    setResult(null);
    try {
      const data = await adminFetch(
        `/admin/automations/templates/${template.key}/segment-preview`,
        {
          method: "POST",
          body: JSON.stringify({ segment: { scope, locationId: locationId || undefined } }),
        },
      );
      // Snapshot the SEGMENT with the count: the confirm must send exactly
      // what was previewed. Reading the live scope/locationId at send time
      // leaves a one-render window (before the clearing useEffect commits)
      // where a click could pair the new segment with the old count — and
      // the server's drift check can't catch two segments sharing a count.
      if (previewSeq.current === requestId) {
        setPreview({ ...data, scope, locationId });
      }
    } catch (e) {
      if (previewSeq.current === requestId) {
        setResult({ ok: false, text: "Preview failed: " + e.message });
      }
    } finally {
      if (previewSeq.current === requestId) setPreviewing(false);
    }
  };

  const sendSegment = async () => {
    if (!preview || preview.overCap || !preview.count || sending) return;
    setSending(true);
    setResult(null);
    try {
      const data = await adminFetch(
        `/admin/automations/templates/${template.key}/segment-send`,
        {
          method: "POST",
          body: JSON.stringify({
            segment: { scope: preview.scope, locationId: preview.locationId || undefined },
            expectedCount: preview.count,
          }),
        },
      );
      // success:false = some enrollments THREW (server keeps 200 with the
      // summary) — render the message in the alert tone so the retry note
      // is impossible to miss.
      setResult({ ok: data.success !== false, text: data.message || "Segment enrolled." });
      setPreview(null);
      onSent?.();
    } catch (e) {
      setResult({ ok: false, text: e.message });
      setPreview(null); // 409 drift or failure — force a fresh preview
    } finally {
      setSending(false);
    }
  };

  useEffect(() => {
    if (selected) return undefined;
    const q = search.trim();
    if (q.length < 2) {
      // Clearing back below 2 chars cancels any in-flight debounce; reset the
      // spinner too, or it stays stuck on "Searching…" with an empty input.
      setResults([]);
      setSearching(false);
      return undefined;
    }
    let cancelled = false;
    // Drop results from the previous query so a stale row can't be clicked
    // and enrolled under the new search text during the debounce window.
    setResults([]);
    setSearching(true);
    const t = setTimeout(async () => {
      try {
        const data = await adminFetch(
          `/admin/customers?search=${encodeURIComponent(q)}&limit=8&suggest=1`,
        );
        if (!cancelled) setResults(data?.customers || []);
      } catch {
        if (!cancelled) setResults(null); // null = the search failed
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [search, selected]);

  // GET /admin/customers maps rows to camelCase (firstName/lastName); accept
  // snake_case too so a mapper change can't blank every result row.
  const customerName = (c) =>
    [c.firstName || c.first_name, c.lastName || c.last_name]
      .filter(Boolean)
      .join(" ") ||
    c.email ||
    "Unnamed customer";

  const send = async () => {
    if (!selected || sending) return;
    setSending(true);
    setResult(null);
    try {
      const data = await adminFetch(
        `/admin/automations/templates/${template.key}/trigger`,
        {
          method: "POST",
          body: JSON.stringify({ customerId: selected.id }),
        },
      );
      setResult({
        ok: !!data.enrolled,
        text: data.message || (data.enrolled ? "Enrolled." : "Not enrolled."),
      });
      if (data.enrolled) onSent?.();
    } catch (e) {
      setResult({ ok: false, text: "Send failed: " + e.message });
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog open onClose={onClose}>
      <DialogHeader onClose={onClose}>
        <DialogTitle>Send "{template.name}"</DialogTitle>
      </DialogHeader>
      <DialogBody className="space-y-3">
          <div className="flex gap-2 [&>*]:flex-1">
            {[
              { key: "single", label: "One customer" },
              { key: "segment", label: "Segment" },
            ].map((m) => (
              <Button key={m.key} type="button" aria-pressed={mode === m.key} onClick={() => setMode(m.key)}>
                {m.label}
              </Button>
            ))}
          </div>
          {mode === "segment" && (
            <>
              <Field label="Who">
                <Select value={scope} onChange={(e) => setScope(e.target.value)}>
                  {SEGMENT_SCOPE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </Select>
              </Field>
              <Field label="Location">
                <Select value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                  {SEGMENT_LOCATION_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </Select>
              </Field>
              {preview && !preview.overCap && preview.count > 0 && (
                <div className="text-14 text-zinc-900 border-hairline border-zinc-200 rounded-sm px-3 py-2.5">
                  <span className="u-nums font-medium">{preview.count}</span>{" "}
                  customers will be enrolled. Emails drain at ~50/minute.
                </div>
              )}
              {preview && !preview.overCap && preview.count === 0 && (
                <div className="text-14 text-ink-secondary">
                  No customers match this segment — nothing to send.
                </div>
              )}
              {preview && preview.overCap && (
                <div className="text-14 text-alert-fg">
                  {preview.count} customers exceeds the {preview.cap}-customer
                  cap for one send — narrow the segment.
                </div>
              )}
            </>
          )}
          {mode === "single" && (selected ? (
            <div className="flex items-center justify-between gap-3 border-hairline border-zinc-200 rounded-sm px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-14 font-medium text-zinc-900 truncate">
                  {customerName(selected)}
                </div>
                <div className={cn("text-14 truncate", selected.email ? "text-ink-secondary" : "text-alert-fg")}>
                  {selected.email || "No email on file"}
                </div>
              </div>
              <Button
                onClick={() => {
                  setSelected(null);
                  setResult(null);
                }}
              >
                Change
              </Button>
            </div>
          ) : (
            <>
              <SearchInput aria-label="Search customer by name"
                autoFocus
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {searching && (
                <div className="text-14 text-ink-secondary">Searching…</div>
              )}
              {!searching && search.trim().length >= 2 && (
                <CustomerSearchNote results={results} />
              )}
              {results?.length > 0 && (
                <div className="border-hairline border-zinc-200 rounded-sm divide-y divide-zinc-100 max-h-60 overflow-y-auto">
                  {renderWithDidYouMean(results, (c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => {
                        setSelected(c);
                        setResults([]);
                      }}
                      className="w-full text-left px-3 py-2 hover:bg-zinc-50"
                    >
                      <div className="text-14 font-medium text-zinc-900">
                        {customerName(c)}
                      </div>
                      <div className="text-14 text-ink-secondary">
                        {c.email || "No email"}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </>
          ))}
          {result && <ActionFeedback error={!result.ok}>{result.text}</ActionFeedback>}
      </DialogBody>
      <DialogFooter>
            {mode === "single" ? (
              <Button
                onClick={send}
                disabled={!selected || !selected.email || sending}
              >
                {sending ? "Sending…" : "Send"}
              </Button>
            ) : preview && !preview.overCap && preview.count > 0 ? (
              <Button onClick={sendSegment} disabled={sending}>
                {sending
                  ? "Enrolling…"
                  : `Send to ${preview.count} customers`}
              </Button>
            ) : (
              <Button onClick={runPreview} disabled={previewing}>
                {previewing ? "Counting…" : "Count"}
              </Button>
            )}
      </DialogFooter>
    </Dialog>
  );
}

// ── Template editor modal ──────────────────────────────────────────────

function TemplateEditorModal({ templateKey, onClose, onSaved }) {
  const [template, setTemplate] = useState(null);
  const [steps, setSteps] = useState([]);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState(null);
  const [testEmail, setTestEmail] = useState("contact@wavespestcontrol.com");
  const [testing, setTesting] = useState(false);
  const [adding, setAdding] = useState(false);
  // Only the newest detail request may write state, so a slow earlier
  // response can never overwrite a retry.
  const loadSeq = useRef(0);

  const load = useCallback(({ background = false } = {}) => {
    const requestId = ++loadSeq.current;
    if (!background) setLoading(true);
    adminFetch(`/admin/automations/templates/${templateKey}`)
      .then((d) => {
        if (loadSeq.current !== requestId) return;
        setTemplate(d.template);
        setSteps(d.steps || []);
      })
      .catch(() => {
        if (loadSeq.current !== requestId) return;
        // A first load that fails shows the Retry state (no template); only a
        // refresh after a change needs its own line.
        if (background) setToast({ text: "Could not reload the steps. Close and reopen this window.", error: true });
      })
      .finally(() => {
        if (loadSeq.current === requestId && !background) setLoading(false);
      });
  }, [templateKey]);
  useEffect(() => {
    load();
    return () => {
      loadSeq.current += 1;
    };
  }, [load]);

  const handleStepChanged = useCallback(() => {
    // Background reload keeps StepEditor instances mounted so saving or adding
    // one step never wipes unsaved edits in sibling steps.
    load({ background: true });
    onSaved?.();
  }, [load, onSaved]);

  const addStep = async () => {
    // One step per press: a second tap while the first is saving adds nothing.
    setAdding(true);
    try {
      await adminFetch(`/admin/automations/templates/${templateKey}/steps`, {
        method: "POST",
        body: JSON.stringify({ delayHours: steps.length === 0 ? 0 : 24 }),
      });
      handleStepChanged();
    } catch (e) {
      setToast({ text: "Add failed: " + e.message, error: true });
    }
    setAdding(false);
  };

  const sendTest = async () => {
    if (!testEmail) return;
    setTesting(true);
    setToast(null);
    try {
      const r = await adminFetch(
        `/admin/automations/templates/${templateKey}/test`,
        {
          method: "POST",
          body: JSON.stringify({ toEmail: testEmail }),
        },
      );
      setToast(testSendAnswer(r.results, testEmail));
    } catch (e) {
      setToast({ text: "Test failed: " + e.message, error: true });
    } finally {
      setTesting(false);
    }
  };

  // One Dialog stays mounted through loading, error and ready, so the dialog
  // name, focus containment and the opener to restore are never lost between
  // states. size=lg + max-w-4xl keeps the original desktop width; below md
  // the primitive fills the phone viewport.
  return (
    <Dialog open onClose={onClose} size="lg" className="max-w-4xl">
      <DialogHeader onClose={onClose}>
        <DialogTitle>{template ? template.name : "Automation steps"}</DialogTitle>
      </DialogHeader>
      <DialogBody className="space-y-4">
        {loading && <div role="status" className="text-14 text-ink-secondary p-6 text-center">Loading…</div>}
        {/* A failed load stays inside the editor, so it can be tried again without closing and reopening the row. */}
        {!loading && !template && (
          <ActionFeedback error onRetry={load}>This automation could not be loaded. Nothing was changed.</ActionFeedback>
        )}
        {!loading && template && (
          <>
            {steps.length === 0 && <p className="text-14 text-alert-fg">No steps yet. Nothing is sent until one is added.</p>}
            {steps.map((step, i) => (
              <StepEditor key={step.id} step={step} stepIndex={i} totalSteps={steps.length} templateKey={template.key}
                onSaved={handleStepChanged} onDeleted={handleStepChanged} />
            ))}
            {steps.length > 0 && (
              <div className="flex flex-col gap-2 border-t border-hairline border-zinc-200 pt-3 md:flex-row md:items-end">
                <Field label="Test address" className="min-w-0 md:w-80">
                  <Input type="email" value={testEmail} onChange={(e) => setTestEmail(e.target.value)} />
                </Field>
                <Button className="self-start md:self-auto" onClick={sendTest} disabled={testing}>
                  {testing ? "Sending…" : "Send test"}
                </Button>
              </div>
            )}
            {toast && <ActionFeedback error={toast.error}>{toast.text}</ActionFeedback>}
          </>
        )}
      </DialogBody>
      {!loading && template && (
        <DialogFooter><Button onClick={addStep} disabled={adding}>Add step</Button></DialogFooter>
      )}
    </Dialog>
  );
}

// When a step goes out, from its saved delay.
function stepTiming(hours, stepIndex) {
  const before = stepIndex === 0 ? "the start" : `step ${stepIndex}`;
  if (!hours) return stepIndex === 0 ? "Sent at the start" : `Sent right after ${before}`;
  return `${hours} ${hours === 1 ? "hour" : "hours"} after ${before}`;
}

// ── Step editor ───────────────────────────────────────────────────────

function StepEditor({ step, stepIndex, totalSteps, templateKey, onSaved, onDeleted }) {
  const { ask, dialog } = useAdminDialogs(step.id);
  const [delayText, setDelayText] = useState(String(step.delay_hours ?? 0));
  const [subject, setSubject] = useState(step.subject || "");
  const [previewText, setPreviewText] = useState(step.preview_text || "");
  const [htmlBody, setHtmlBody] = useState(step.html_body || "");
  const [textBody, setTextBody] = useState(step.text_body || "");
  const [enabled, setEnabled] = useState(!!step.enabled);
  const [saving, setSaving] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  // What the last save or delete did: { text, error }.
  const [status, setStatus] = useState(null);

  const copyShareLink = async () => {
    if (!step.preview_token) return;
    const url = `${window.location.origin}/api/public/automation-preview/${step.id}/${step.preview_token}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API may be unavailable (insecure context, etc.) — fall back
      // to a simple prompt so operator can copy manually.
      await ask("Copy the preview link manually.", { confirmLabel: "Done", input: "Preview link", value: url, cancelLabel: null });
    }
  };

  const save = async () => {
    // A blank box is not 0: a delay of 0 sends the step at once.
    if (!/^\d{1,5}$/.test(delayText.trim())) return setStatus({ text: "Enter the delay in whole hours, 0 or more.", error: true });
    const delayHours = Number(delayText);
    setSaving(true);
    setStatus(null);
    try {
      await adminFetch(`/admin/automations/steps/${step.id}`, {
        method: "PUT",
        body: JSON.stringify({
          delayHours,
          subject,
          previewText,
          htmlBody,
          textBody,
          enabled,
        }),
      });
      setStatus({ text: "Saved." });
      onSaved?.();
    } catch (e) {
      setStatus({ text: "Save failed: " + e.message, error: true });
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!(await ask("Delete this step?", { confirmLabel: "Delete step" }))) return;
    try {
      await adminFetch(`/admin/automations/steps/${step.id}`, {
        method: "DELETE",
      });
      onDeleted?.();
    } catch (e) {
      setStatus({ text: "Delete failed: " + e.message, error: true });
    }
  };

  const applyAiDraft = async ({ prompt, tone, includeCTA }) => {
    const r = await adminFetch("/admin/automations/draft-ai", {
      method: "POST",
      body: JSON.stringify({
        templateKey,
        stepGoal: prompt,
        stepIndex,
        totalSteps,
        tone,
        includeCTA,
      }),
    });
    const d = r.draft || {};
    if (d.subject) setSubject(d.subject);
    if (d.previewText) setPreviewText(d.previewText);
    if (d.htmlBody) setHtmlBody(d.htmlBody);
    if (d.textBody) setTextBody(d.textBody);
    setAiOpen(false);
    setStatus({ text: "Draft added. Check it, then save." });
  };

  return (
    <Card className="space-y-3 p-4">
      {dialog}
      <div className="text-14">
        <span className="font-medium text-zinc-900">Step {stepIndex + 1}</span>{" "}
        <span className="text-ink-secondary">{stepTiming(step.delay_hours, stepIndex)}</span>
      </div>
      <div className="u-scroll-strip -m-1 flex gap-2 p-1 [&>*]:shrink-0">
        <Button onClick={() => setPreviewOpen(true)} disabled={!htmlBody}>Preview</Button>
        <Button onClick={copyShareLink} disabled={!step.preview_token || !htmlBody}>{copied ? "Copied" : "Copy"}</Button>
        <Button onClick={() => setAiOpen(true)}>Draft</Button>
        <Button variant="ghost" onClick={remove}>Delete</Button>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Delay in hours" className="w-32">
          <Input type="text" inputMode="numeric" value={delayText} onChange={(e) => setDelayText(e.target.value)} />
        </Field>
        {!step.gate_controlled && <Checkbox label="Send this step" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />}
      </div>
      {step.gate_controlled && <p className="text-14 text-warn-fg">Sent only while new-lead follow-ups are switched on.</p>}
      <Field label="Subject">
        <Input type="text" value={subject} onChange={(e) => setSubject(e.target.value)} />
      </Field>
      <Field label="Preview text">
        <Input type="text" value={previewText} onChange={(e) => setPreviewText(e.target.value)} />
      </Field>
      <Field label="HTML body">
        <Textarea rows={10} value={htmlBody} onChange={(e) => setHtmlBody(e.target.value)} />
      </Field>
      <Field label="Plain text">
        <Textarea rows={3} value={textBody} onChange={(e) => setTextBody(e.target.value)} />
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={save} disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
        {status && <ActionFeedback error={status.error}>{status.text}</ActionFeedback>}
      </div>
      {aiOpen && (
        <AiDraftModal onClose={() => setAiOpen(false)} onDraft={applyAiDraft} />
      )}
      {previewOpen && (
        <StepPreviewModal
          subject={subject}
          previewText={previewText}
          htmlBody={htmlBody}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </Card>
  );
}

// ── Preview modal — renders step HTML in a sandboxed iframe with
//    {{placeholder}} values filled in so the operator sees what the
//    recipient would actually receive.
function StepPreviewModal({ subject, previewText, htmlBody, onClose }) {
  const sample = {
    first_name: "Friend",
    last_name: "Nguyen",
    email: "friend@example.com",
  };
  const fill = (s) =>
    (s || "")
      .replace(/\{\{\s*first_name\s*\}\}/g, sample.first_name)
      .replace(/\{\{\s*last_name\s*\}\}/g, sample.last_name)
      .replace(/\{\{\s*email\s*\}\}/g, sample.email)
      .replace(/\{first_name\}/g, sample.first_name)
      .replace(/\{last_name\}/g, sample.last_name);

  const doc = `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>body{font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif;color:#18181b;max-width:640px;margin:24px auto;padding:0 20px;line-height:1.55;}
    h1,h2,h3{line-height:1.2;margin-top:1.2em;}
    h2{font-size:20px;}
    p{margin:0 0 14px;}
    ul,ol{margin:0 0 14px 20px;}
    a{color:#18181b;text-decoration:underline;}
  </style></head><body>${fill(htmlBody || "<p>(no body)</p>")}</body></html>`;

  // Stacked above the editor Dialog (layer 120). useModalFocus gives the
  // topmost dialog the keyboard, so Escape closes only this preview.
  return (
    <Dialog open onClose={onClose} size="lg" layer={130} aria-label="Step preview">
      <DialogHeader onClose={onClose}>
        <DialogTitle>{fill(subject) || "No subject"}</DialogTitle>
        {previewText && <div className="text-14 text-ink-secondary [overflow-wrap:anywhere]">{fill(previewText)}</div>}
      </DialogHeader>
      <iframe
        srcDoc={doc}
        sandbox=""
        title="step preview"
        className="w-full h-[60vh] border-0 bg-white"
      />
    </Dialog>
  );
}

// ── AI draft box ───────────────────────────────────────────────────────

function AiDraftModal({ onClose, onDraft }) {
  const [prompt, setPrompt] = useState("");
  const [tone, setTone] = useState("Neighborly, owner-operator");
  const [includeCTA, setIncludeCTA] = useState(true);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  const run = async () => {
    if (prompt.trim().length < 4) {
      setErr("Say what this step should say, in a few words or more.");
      return;
    }
    setLoading(true);
    setErr("");
    try {
      await onDraft({ prompt, tone, includeCTA });
    } catch (e) {
      setErr(e.message);
      setLoading(false);
    }
  };

  // Nothing closes the box while a draft is on its way. The draft fills the step's boxes when
  // it lands, and that must not happen behind the box, on top of what was typed since.
  const close = () => { if (!loading) onClose(); };

  return (
    <Dialog open onClose={close} layer={140}>
      <DialogHeader>
        <DialogTitle>Draft with AI</DialogTitle>
      </DialogHeader>
      <DialogBody className="space-y-3">
        <Field label="What should this email say?">
          <Textarea rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </Field>
        <Field label="Tone">
          <Input type="text" value={tone} onChange={(e) => setTone(e.target.value)} />
        </Field>
        <Checkbox label="End with a call to action" checked={includeCTA} onChange={(e) => setIncludeCTA(e.target.checked)} />
        {err && <ActionFeedback error>{err}</ActionFeedback>}
      </DialogBody>
      <DialogFooter>
        <Button onClick={close} variant="ghost" disabled={loading}>Cancel</Button>
        <Button onClick={run} disabled={loading}>{loading ? "Drafting…" : "Draft"}</Button>
      </DialogFooter>
    </Dialog>
  );
}
