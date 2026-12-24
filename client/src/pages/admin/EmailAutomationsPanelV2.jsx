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
import { createPortal } from "react-dom";
import { ActionFeedback, Dialog, DialogHeader, DialogTitle, DialogBody, DialogFooter, Badge, Button, Card, Switch, Table, TBody, TD, TH, THead, TR, UiSurface, cn } from "../../components/ui";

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
      {" "}
      <div className="flex items-center justify-between">
        {" "}
        <div>
          {" "}
          <h2 className="text-18 font-medium text-zinc-900">
            Automations
          </h2>{" "}
          <p className="text-14 text-ink-secondary mt-0.5">
            Transactional email sequences sent via SendGrid. Each template has
            one or more steps; the runner ticks every minute and fires steps per
            their delay. Unsubscribe / bounce / spam events cancel active
            enrollments automatically.
          </p>{" "}
        </div>
      </div>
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
          <Table layout="records">
            <THead>
              <TR>
                <TH>Name</TH>
                <TH>Group</TH>
                <TH>Steps</TH>
                <TH>Active</TH>
                <TH>Enabled</TH>
                <TH></TH>
              </TR>
            </THead>
            <TBody>
              {templates.map((t) => {
                const activeCount = t.enrollment_counts?.active || 0;
                return (
                  <TR key={t.key}>
                    <TD data-label="Name"><div className="min-w-0">
                      {" "}
                      <div className="text-14 font-medium text-zinc-900">
                        {t.name}
                      </div>{" "}
                      <div className="text-14 text-ink-tertiary">
                        {t.description}
                      </div>{" "}</div>
                    </TD>
                    <TD data-label="Group"><div className="min-w-0">
                      {" "}
                      <Badge tone="neutral">
                        {t.asm_group}
                      </Badge>{" "}</div>
                    </TD>
                    <TD data-label="Steps"><div className="min-w-0">
                      {" "}
                      <span className="u-nums text-zinc-900 mr-2">
                        {t.step_count}
                      </span>
                      {t.step_count === 0 && (
                        <Badge tone="alert">No steps — won't send</Badge>
                      )}</div>
                    </TD>
                    <TD data-label="Active" className="u-nums text-ink-secondary">
                      {activeCount}
                    </TD>
                    <TD data-label="Enabled"><div className="min-w-0">
                      {" "}
                      <Switch
                        aria-label={t.name}
                        checked={!!t.enabled}
                        onChange={() => toggleEnabled(t)}
                      />{" "}</div>
                    </TD>
                    <TD className="text-right whitespace-nowrap">
                      {" "}
                      <Button
                        className="mr-2"
                        disabled={!t.enabled || !t.has_local_content}
                        title={
                          !t.enabled
                            ? "Enable this automation first"
                            : !t.has_local_content
                              ? "No enabled step has content yet — there is nothing to send"
                              : undefined
                        }
                        onClick={() => setSendTemplate(t)}
                      >
                        Send
                      </Button>{" "}
                      <Button
                        onClick={() => setSelectedKey(t.key)}
                      >
                        Edit steps
                      </Button>{" "}
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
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

  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex items-start justify-center bg-black/40 overflow-y-auto p-0 sm:p-4"
      onClick={onClose}
    >
      {" "}
      <div
        className="bg-white border-hairline border-zinc-300 rounded-none sm:rounded-sm shadow-xl w-full min-h-full sm:min-h-0 max-w-none sm:max-w-lg my-0 sm:my-8 box-border pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
        onClick={(e) => e.stopPropagation()}
      >
        {" "}
        <div className="p-5 border-b border-hairline border-zinc-200 flex items-start justify-between gap-3">
          {" "}
          <div>
            {" "}
            <h3 className="text-16 font-medium text-zinc-900">
              Send "{template.name}"
            </h3>{" "}
            <p className="text-14 text-ink-secondary mt-0.5">
              Enrolls the customer in this sequence — step 1 sends on its
              configured delay. Customers need an email on file.
            </p>{" "}
          </div>{" "}
          <button
            type="button"
            onClick={onClose}
            className="text-ink-tertiary hover:text-zinc-900 text-14"
          >
            ×
          </button>{" "}
        </div>{" "}
        <div className="p-5 space-y-3">
          <div className="flex gap-2">
            {[
              { key: "single", label: "One customer" },
              { key: "segment", label: "Segment" },
            ].map((m) => {
              const active = mode === m.key;
              return (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => setMode(m.key)}
                  aria-current={active ? "page" : undefined}
                  className={
                    "ui-btn-secondary h-8 px-3 rounded-sm border-hairline text-14 font-medium uppercase tracking-label u-focus-ring " +
                    (active
                      ? "bg-zinc-900 text-white border-zinc-900"
                      : "bg-white text-zinc-700 border-zinc-200 hover:bg-zinc-50")
                  }
                >
                  {m.label}
                </button>
              );
            })}
          </div>
          {mode === "segment" && (
            <>
              <div>
                <label className="block text-14 uppercase tracking-label text-ink-secondary mb-1">
                  Who
                </label>
                <select
                  value={scope}
                  onChange={(e) => setScope(e.target.value)}
                  className="w-full bg-white border-hairline border-zinc-300 rounded-sm py-2 px-3 text-14 text-zinc-900"
                >
                  {SEGMENT_SCOPE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-14 uppercase tracking-label text-ink-secondary mb-1">
                  Location
                </label>
                <select
                  value={locationId}
                  onChange={(e) => setLocationId(e.target.value)}
                  className="w-full bg-white border-hairline border-zinc-300 rounded-sm py-2 px-3 text-14 text-zinc-900"
                >
                  {SEGMENT_LOCATION_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </div>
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
            <div className="flex items-center justify-between border-hairline border-zinc-200 rounded-sm px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-14 font-medium text-zinc-900 truncate">
                  {customerName(selected)}
                </div>
                <div className="text-14 text-ink-secondary truncate">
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
          {result && (
            <div
              className={cn(
                "text-14",
                result.ok ? "text-zinc-900" : "text-alert-fg",
              )}
            >
              {result.text}
            </div>
          )}
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-hairline border-zinc-200">
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
            {mode === "single" ? (
              <Button
                onClick={send}
                disabled={!selected || !selected.email || sending}
                title={
                  selected && !selected.email
                    ? "This customer has no email on file"
                    : undefined
                }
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
                {previewing ? "Counting…" : "Preview count"}
              </Button>
            )}
          </div>
        </div>{" "}
      </div>{" "}
    </div>,
    document.body,
  );
}

// ── Template editor modal ──────────────────────────────────────────────

function TemplateEditorModal({ templateKey, onClose, onSaved }) {
  const [template, setTemplate] = useState(null);
  const [steps, setSteps] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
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
    setLoadError("");
    adminFetch(`/admin/automations/templates/${templateKey}`)
      .then((d) => {
        if (loadSeq.current !== requestId) return;
        setTemplate(d.template);
        setSteps(d.steps || []);
      })
      .catch((e) => {
        if (loadSeq.current !== requestId) return;
        // A first load that fails shows the Retry state; only a refresh after
        // a change needs its own line, so no stale one outlives a retry.
        if (background) setToast({ text: "Could not reload the steps. Close and reopen this window.", error: true });
        else setLoadError(e.message);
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
      <EditorHeader template={template} onClose={onClose} />
      <DialogBody className="space-y-4">
        {loading ? (
          <div role="status" className="text-14 text-ink-secondary p-6 text-center">
            Loading…
          </div>
        ) : !template ? (
          <EditorLoadError message={loadError} onRetry={load} onClose={onClose} />
        ) : (
          <>
            <EditorSteps
              steps={steps}
              templateKey={template.key}
              onChanged={handleStepChanged}
            />
            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-hairline border-zinc-200">
              <Button onClick={addStep} disabled={adding}>+ Add step</Button>
              <div className="ml-auto flex items-center gap-2">
                <input
                  type="email"
                  aria-label="Test email address"
                  value={testEmail}
                  onChange={(e) => setTestEmail(e.target.value)}
                  className="bg-white border-hairline border-zinc-300 rounded-sm py-1.5 px-2 text-14 text-zinc-900 font-mono w-56"
                  placeholder="test@wavespestcontrol.com"
                />
                <Button onClick={sendTest} disabled={testing || steps.length === 0}>
                  {testing ? "Sending…" : "Send test sequence"}
                </Button>
              </div>
            </div>
            {toast && <ActionFeedback error={toast.error}>{toast.text}</ActionFeedback>}
          </>
        )}
      </DialogBody>
    </Dialog>
  );
}

function EditorHeader({ template, onClose }) {
  return (
    <DialogHeader className="flex items-start justify-between gap-3">
      <div className="flex-1 min-w-0">
        <DialogTitle>{template ? template.name : "Automation steps"}</DialogTitle>
        {template && (
          <>
            <p className="text-14 text-ink-secondary mt-0.5">
              {template.description}
            </p>
            <div className="flex flex-wrap items-center gap-2 mt-2">
              <Badge tone="neutral">{template.asm_group}</Badge>
              <Badge tone={template.enabled ? "strong" : "neutral"}>
                {template.enabled ? "Enabled" : "Disabled"}
              </Badge>
              <span className="text-14 text-ink-tertiary">
                key: {template.key}
              </span>
            </div>
          </>
        )}
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close"
        className="flex h-11 w-11 shrink-0 items-center justify-center text-ink-tertiary hover:text-zinc-900 text-18"
      >
        ×
      </button>
    </DialogHeader>
  );
}

// A failed detail load stays inside the editor surface so the operator sees
// what happened and can retry without closing and reopening the row.
function EditorLoadError({ message, onRetry, onClose }) {
  return (
    <div role="alert" className="space-y-3 p-6 text-center">
      <p className="text-14 text-alert-fg">
        Could not load this automation{message ? `: ${message}` : "."}
      </p>
      <p className="text-14 text-ink-secondary">
        Nothing was changed. Try again, or close this window.
      </p>
      <div className="flex justify-center gap-2">
        <Button onClick={onRetry}>Retry</Button>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
    </div>
  );
}

function EditorSteps({ steps, templateKey, onChanged }) {
  if (steps.length === 0) {
    return (
      <div className="text-14 text-alert-fg p-6 text-center border-hairline border-zinc-200 border-dashed rounded-sm">
        No steps yet. Add the first step to define what the email says. Until
        then, new enrollments on this template will not send any emails.
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {steps.map((s, i) => (
        <StepEditor
          key={s.id}
          step={s}
          stepIndex={i}
          totalSteps={steps.length}
          templateKey={templateKey}
          onSaved={onChanged}
          onDeleted={onChanged}
        />
      ))}
    </div>
  );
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
  const [status, setStatus] = useState("");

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
    if (!/^\d{1,5}$/.test(delayText.trim())) return setStatus("Enter the delay in whole hours, 0 or more.");
    const delayHours = Number(delayText);
    setSaving(true);
    setStatus("");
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
      setStatus("Saved.");
      onSaved?.();
    } catch (e) {
      setStatus("Save failed: " + e.message);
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
      setStatus("Delete failed: " + e.message);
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
    setStatus("AI draft inserted. Review and Save.");
  };

  return (
    <Card className="p-4">
      {dialog}
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <span className="text-14 font-medium text-zinc-900">
            Step {stepIndex + 1}
          </span>{" "}
          <span className="text-14 text-ink-tertiary">
            {stepIndex === 0
              ? `Fires ${step.delay_hours}h after enroll`
              : `Fires ${step.delay_hours}h after step ${stepIndex}`}
          </span>{" "}
        </div>{" "}
        <div className="flex items-center gap-2">
          {" "}
          <Button
            onClick={() => setPreviewOpen(true)}
            disabled={!htmlBody}
          >
            Preview
          </Button>{" "}
          <Button
            onClick={copyShareLink}
            disabled={!step.preview_token || !htmlBody}
          >
            {copied ? "Link copied " : "Copy"}
          </Button>{" "}
          <Button onClick={() => setAiOpen(true)}>
            Draft with AI
          </Button>{" "}
          <button
            type="button"
            onClick={remove}
            className="text-14 px-2 py-1 border-hairline border-zinc-300 rounded-sm text-ink-secondary hover:text-alert-fg hover:border-alert-fg u-focus-ring"
          >
            Delete
          </button>{" "}
        </div>{" "}
      </div>{" "}
      <div className="grid grid-cols-3 gap-3 mb-3">
        <div>
          <label className="block text-14 uppercase tracking-label text-ink-secondary mb-1">
            Delay (hours)
          </label>{" "}
          <input
            type="text"
            inputMode="numeric"
            aria-label="Delay in hours"
            value={delayText}
            onChange={(e) => setDelayText(e.target.value)}
            className="w-full bg-white border-hairline border-zinc-300 rounded-sm py-1.5 px-2 text-14 text-zinc-900 font-mono"
          />{" "}
        </div>{" "}
        <div className="col-span-2 flex items-end gap-2">
          {" "}
          <label className="inline-flex items-center gap-2 text-14 text-ink-secondary">
            {" "}
            <input
              type="checkbox"
              checked={enabled}
              disabled={!!step.gate_controlled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            Step enabled
          </label>
          {step.gate_controlled ? (
            <Badge tone="neutral">Sent only while GATE_NEW_LEAD_DRIP_STEPS is on</Badge>
          ) : (
            !enabled && <Badge tone="neutral">Disabled — skipped</Badge>
          )}
        </div>{" "}
      </div>{" "}
      <div className="mb-3">
        {" "}
        <label className="block text-14 uppercase tracking-label text-ink-secondary mb-1">
          Subject
        </label>{" "}
        <input
          type="text"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          className="w-full bg-white border-hairline border-zinc-300 rounded-sm py-1.5 px-2 text-14 text-zinc-900"
          placeholder="Hi {{first_name}}, here's what to expect…"
        />{" "}
      </div>{" "}
      <div className="mb-3">
        {" "}
        <label className="block text-14 uppercase tracking-label text-ink-secondary mb-1">
          Preview text
        </label>{" "}
        <input
          type="text"
          value={previewText}
          onChange={(e) => setPreviewText(e.target.value)}
          className="w-full bg-white border-hairline border-zinc-300 rounded-sm py-1.5 px-2 text-14 text-zinc-900"
        />{" "}
      </div>{" "}
      <div className="mb-3">
        {" "}
        <label className="block text-14 uppercase tracking-label text-ink-secondary mb-1">
          HTML body
        </label>{" "}
        <textarea
          value={htmlBody}
          onChange={(e) => setHtmlBody(e.target.value)}
          rows={10}
          className="w-full bg-white border-hairline border-zinc-300 rounded-sm py-2 px-3 text-14 text-zinc-900 font-mono"
          placeholder="<p>Hi {{first_name}}, welcome to Waves…</p>"
        />{" "}
        <p className="text-14 text-ink-tertiary mt-1">
          Use <code>{"{{first_name}}"}</code>/ <code>{"{{last_name}}"}</code>/{" "}
          <code>{"{{email}}"}</code>for personalization. SendGrid appends the
          unsub footer automatically based on the automation's ASM group.
        </p>{" "}
      </div>{" "}
      <div className="mb-3">
        {" "}
        <label className="block text-14 uppercase tracking-label text-ink-secondary mb-1">
          Plain-text fallback
        </label>{" "}
        <textarea
          value={textBody}
          onChange={(e) => setTextBody(e.target.value)}
          rows={3}
          className="w-full bg-white border-hairline border-zinc-300 rounded-sm py-2 px-3 text-14 text-zinc-900"
        />{" "}
      </div>{" "}
      <div className="flex items-center gap-2 pt-2 border-t border-hairline border-zinc-200">
        {" "}
        <Button onClick={save} disabled={saving}>
          {saving ? "Saving…" : "Save step"}
        </Button>
        {status && <span className="text-14 text-ink-secondary">{status}</span>}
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
      <DialogHeader className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-14 uppercase tracking-label text-ink-tertiary">
            Subject
          </div>
          <div className="text-14 text-zinc-900 truncate">
            {fill(subject) || (
              <span className="text-ink-tertiary">(no subject)</span>
            )}
          </div>
          {previewText && (
            <>
              <div className="text-14 uppercase tracking-label text-ink-tertiary mt-2">
                Preview text
              </div>
              <div className="text-14 text-ink-secondary truncate">
                {fill(previewText)}
              </div>
            </>
          )}
          <div className="text-14 text-ink-tertiary mt-2">
            Rendered with sample first name "Friend" — real sends use the
            subscriber's name.
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="flex h-11 w-11 shrink-0 items-center justify-center text-ink-tertiary hover:text-zinc-900 text-18"
        >
          ×
        </button>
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

// ── AI draft modal (shared visual with newsletter modal) ───────────────

function AiDraftModal({ onClose, onDraft }) {
  const [prompt, setPrompt] = useState("");
  const [tone, setTone] = useState("Neighborly, owner-operator");
  const [includeCTA, setIncludeCTA] = useState(true);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  const run = async () => {
    if (prompt.trim().length < 4) {
      setErr("Describe what this step should say (at least a few words)");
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

  return (
    <Dialog open onClose={onClose} layer={140}>
        <DialogHeader className="flex items-center justify-between">
          {" "}
          <DialogTitle>
            Draft step with AI
          </DialogTitle>{" "}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-11 w-11 shrink-0 items-center justify-center text-ink-tertiary hover:text-zinc-900 text-18"
          >
            ×
          </button>{" "}
        </DialogHeader>
        <DialogBody className="flex-1 space-y-3">
        <div>
          {" "}
          <label className="block text-14 uppercase tracking-label text-ink-secondary mb-1">
            What should this email say?
          </label>{" "}
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={4}
            className="w-full bg-white border-hairline border-zinc-300 rounded-sm py-2 px-3 text-14 text-zinc-900"
            placeholder="e.g. Welcome the customer, explain what happens on their first visit, set expectations about timing + weather delays."
          />{" "}
        </div>{" "}
        <div>
          {" "}
          <label className="block text-14 uppercase tracking-label text-ink-secondary mb-1">
            Tone
          </label>{" "}
          <input
            type="text"
            value={tone}
            onChange={(e) => setTone(e.target.value)}
            className="w-full bg-white border-hairline border-zinc-300 rounded-sm py-2 px-3 text-14 text-zinc-900"
          />{" "}
        </div>{" "}
        <label className="inline-flex items-center gap-2 text-14 text-ink-secondary">
          {" "}
          <input
            type="checkbox"
            checked={includeCTA}
            onChange={(e) => setIncludeCTA(e.target.checked)}
          />
          Include a call to action at the end
        </label>

        </DialogBody>
        <DialogFooter className="flex-wrap">
        {err && <div role="alert" className="basis-full text-14 text-alert-fg">{err}</div>}
          {" "}
          <Button onClick={onClose} variant="ghost" disabled={loading}>
            Cancel
          </Button>{" "}
          <Button onClick={run} disabled={loading}>
            {loading ? "Drafting…" : "Draft it"}
          </Button>{" "}
        </DialogFooter>
    </Dialog>
  );
}
