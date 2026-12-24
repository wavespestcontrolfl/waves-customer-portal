/**
 * Photo assessment detail — the customer's report page (embedded staff
 * preview), tech treatment view, photos, funnel timeline, linking, and the
 * MANUAL send-report action.
 *
 * The "Send report" button here is the only thing that ever emails or texts
 * an assessment report (owner-sends-all-comms rule): it requires an explicit
 * click plus a confirm dialog, and the server mints/refreshes the tokenized
 * link either way so copy-link always works when a send can't. Text is
 * offered only while GATE_ASSESSMENT_ESTIMATE_PAGE is on.
 *
 * Tree & shrub assessments have no customer report page yet: the sheet
 * shows the admin-side view (five health scores, signal copy, findings,
 * photos) and the server withholds Get link / Send report (can_release).
 *
 * Tier 1 V2 — components/ui + Tailwind zinc; alert-fg only for genuine
 * safety flags (venomous / structural).
 */

import { renderWithDidYouMean } from "../../components/admin/DidYouMean";
import { useState, useEffect, useCallback, useId, useLayoutEffect, useRef } from "react";
import {
  Sheet,
  SheetHeader,
  SheetBody,
  Button,
  Badge,
  Tabs,
  TabList,
  Tab,
  TabPanel,
  Input,
  Radio,
  SearchInput,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
} from "../../components/ui";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDateOnly } from "../../lib/timezone";
import { stageOf } from "./PhotoAssessmentsPage";
import { ReportEdits } from "./PhotoAssessmentReportEdits";

const TYPE_LABELS = { lawn: "Lawn Assessment", pest: "Pest Identification", tree_shrub: "Tree & Shrub Assessment" };

const dateTimeET = (v) =>
  v
    ? new Date(v).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: "America/New_York",
      })
    : "—";

function Row({ label, children }) {
  return (
    <div className="flex justify-between gap-3 py-1.5 border-b border-hairline border-zinc-100 last:border-0">
      <div className="text-[14px] text-zinc-500 shrink-0">{label}</div>
      <div className="text-[14px] text-zinc-900 text-right">{children || "—"}</div>
    </div>
  );
}

// Send report: each channel's contact field and wording. Text is offered only
// while the server reports can_text_report (GATE_ASSESSMENT_ESTIMATE_PAGE);
// until then this is the email-only dialog it has always been.
const SEND_CHANNELS = {
  email: { field: "email", label: "Recipient email", inputType: "email", placeholder: "prospect@example.com", verb: "emailed", noun: "Email" },
  sms: { field: "phone", label: "Mobile number", inputType: "tel", placeholder: "(941) 555-0100", verb: "texted", noun: "Text" },
};
const SEND_METHODS = {
  email: { label: "Email", channels: ["email"] },
  sms: { label: "Text message", channels: ["sms"] },
  both: { label: "Text message and email", channels: ["email", "sms"] },
};

// Snapshot first, then the linked lead/customer — matches the server's
// recipient fallback, so "link a contact first" prefills.
const ownContact = (data, field) => data?.assessment?.contact?.[field] || data?.lead?.[field] || data?.customer?.[field] || "";

// One line per channel the send tried, then the link. A text the provider
// may have taken is never worded as a failure: the server's own sentence
// says to check the conversation first. A refused one (an opt-out, a template
// turned off) gives its reason and never asks staff to share the link by hand.
function SendReportResult({ result, to }) {
  return (
    <div className="space-y-2">
      {Object.entries(result.channels).map(([channel, outcome]) => {
        const { field, verb, noun } = SEND_CHANNELS[channel];
        const line = outcome.sent
          ? `Report ${verb} to ${to[field].trim()}.`
          : outcome.uncertain
            ? outcome.error
            : outcome.blocked
              ? `${noun} did not go out. ${outcome.error}`
              : `${noun} did not go out (${outcome.error || "send failed"}) — the link below still works, copy and share it manually.`;
        return <div key={channel} className="text-[14px] text-zinc-900">{line}</div>;
      })}
      <div className="flex gap-2 items-center">
        <Input readOnly value={result.reportUrl || ""} onFocus={(e) => e.target.select()} />
        <Button onClick={() => navigator.clipboard?.writeText(result.reportUrl || "")}>Copy</Button>
      </div>
    </div>
  );
}

// A new form for each open: nothing resets its state, so the detail refresh a
// send triggers (it can fail) cannot clear the result or its warning.
function SendReportDialog(props) {
  return props.open ? <SendReportForm {...props} /> : null;
}

// contactLocked: a technician sends to the contact on file only (the server refuses any other).
function SendReportForm({ open, onClose, type, id, data, onSent, contactLocked }) {
  const canText = data?.assessment?.can_text_report === true;
  const email = ownContact(data, "email");
  const phone = ownContact(data, "phone");
  // Email stays the default; Text is preselected only when a number is the one contact on file.
  const [method, setMethod] = useState(canText && phone && !email ? "sms" : "email");
  const [to, setTo] = useState({ email, phone });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const fieldId = useId();

  const channels = SEND_METHODS[method].channels;
  const send = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const body = Object.fromEntries(channels.map((channel) => [SEND_CHANNELS[channel].field, to[SEND_CHANNELS[channel].field].trim()]));
      // Email alone posts the request it always has; method rides along
      // only where Text is offered.
      if (canText) body.method = method;
      const r = await adminFetch(`/admin/photo-assessments/${type}/${id}/send-report`, { method: "POST", body });
      const sent = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(sent.error || `Send failed (${r.status})`);
      setResult(sent);
      onSent();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose}>
      <DialogHeader>
        <DialogTitle>Send report to customer</DialogTitle>
      </DialogHeader>
      <DialogBody className="space-y-3">
        {result ? <SendReportResult result={result} to={to} /> : (
          <>
            {canText ? (
              <div role="radiogroup" aria-label="Send by" className="flex flex-col">
                {Object.entries(SEND_METHODS).map(([key, { label }]) => (
                  <Radio key={key} id={`${fieldId}-by-${key}`} name={`${fieldId}-by`} label={label} disabled={busy} checked={method === key} onChange={() => setMethod(key)} />
                ))}
              </div>
            ) : (
              <p className="text-[14px] text-zinc-600">
                This emails the tokenized report link. It only ever sends on this click — nothing automated uses it.
              </p>
            )}
            {channels.map((channel) => {
              const { field, label, inputType, placeholder } = SEND_CHANNELS[channel];
              return (
                <div key={channel}>
                  <label htmlFor={`${fieldId}-${field}`} className="block text-[14px] font-medium text-zinc-500 mb-1">{label}</label>
                  <Input id={`${fieldId}-${field}`} type={inputType} value={to[field]} disabled={busy} readOnly={contactLocked} onChange={(e) => setTo({ ...to, [field]: e.target.value })} placeholder={contactLocked ? "None on file" : placeholder} />
                </div>
              );
            })}
            {error ? <div className="text-[14px] text-alert-fg">{error}</div> : null}
          </>
        )}
      </DialogBody>
      <DialogFooter>
        {result ? (
          <Button onClick={onClose}>Done</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
            <Button onClick={send} disabled={busy || !channels.every((channel) => to[SEND_CHANNELS[channel].field].trim())}>{busy ? "Sending…" : "Send"}</Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}

function LinkDialog({ open, onClose, type, id, onLinked, allowLead = true }) {
  // Unclaimed public-funnel rows can't take a lead link (the server 409s:
  // the prospect's own /claim rejects rows that already carry a lead_id) —
  // start on and restrict to the Customer tab for those.
  const [kind, setKind] = useState(allowLead ? "lead" : "customer"); // lead | customer
  const [query, setQuery] = useState("");
  // The newest search that finished, with the record type it searched:
  // { kind, rows }. Only the open tab's own rows show, so a tab switch hides
  // the other tab's rows at once.
  const [found, setFound] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (open) { setKind(allowLead ? "lead" : "customer"); setQuery(""); setFound(null); setError(""); setBusy(false); }
  }, [open, allowLead]);

  useEffect(() => {
    if (!open || query.trim().length < 2) { setFound(null); return undefined; }
    // A reply that lands after the tab or the text changed belongs to an
    // older search: drop it, so a late Lead reply never fills the Customer tab.
    let current = true;
    const t = setTimeout(async () => {
      try {
        const path = kind === "lead"
          ? `/admin/leads?search=${encodeURIComponent(query.trim())}&limit=8`
          : `/admin/customers?search=${encodeURIComponent(query.trim())}&limit=8&suggest=1`;
        const r = await adminFetch(path);
        if (!current || !r.ok) return;
        const data = await r.json();
        if (!current) return;
        const rows = kind === "lead" ? (data.leads || data.rows || []) : (data.customers || data.rows || []);
        setFound({ kind, rows: rows.slice(0, 8) });
      } catch {
        /* type-ahead is best-effort */
      }
    }, 250);
    return () => { current = false; clearTimeout(t); setFound(null); };
  }, [open, kind, query]);

  const results = found?.kind === kind ? found.rows : [];

  // rowKind: the record type the row came from, never the tab open at click time.
  const link = async (rowKind, rowId) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const r = await adminFetch(`/admin/photo-assessments/${type}/${id}/link`, {
        method: "POST",
        body: { [rowKind === "lead" ? "lead_id" : "customer_id"]: rowId },
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `Link failed (${r.status})`);
      onLinked();
      onClose();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose}>
      <DialogHeader>
        <DialogTitle>Link to {kind}</DialogTitle>
      </DialogHeader>
      <DialogBody className="space-y-3">
        <Tabs value={kind} onValueChange={setKind}>
          <TabList scrollable aria-label="Link record type">
            <Tab value="lead" disabled={!allowLead}>Lead</Tab>
            <Tab value="customer">Customer</Tab>
          </TabList>
        </Tabs>
        {!allowLead ? (
          <p className="text-[14px] text-zinc-500">
            Lead linking is unavailable until the prospect unlocks their report — their claim creates and links the lead.
          </p>
        ) : null}
        <SearchInput aria-label={`Search ${kind}s by name, phone, email…`} value={query} onChange={(e) => setQuery(e.target.value)} />
        {results.length ? (
          <div className="border border-hairline border-zinc-200 rounded-[14px] overflow-hidden divide-y divide-zinc-100">
            {renderWithDidYouMean(results, (r) => (
              <button
                key={r.id}
                type="button"
                disabled={busy}
                onClick={() => link(found.kind, r.id)}
                className="w-full min-h-[44px] text-left px-3 py-2.5 text-[14px] text-zinc-900 hover:bg-zinc-50"
              >
                {/* Leads return snake_case fields; /api/admin/customers returns camelCase. */}
                {[r.first_name || r.firstName, r.last_name || r.lastName].filter(Boolean).join(" ") || r.name || r.id}
                <span className="text-zinc-500"> {r.phone || r.email || ""}</span>
              </button>
            ))}
          </div>
        ) : found?.kind === kind ? (
          <div className="text-[14px] text-zinc-500">No matches.</div>
        ) : null}
        {error ? <div className="text-[14px] text-alert-fg">{error}</div> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={busy}>Close</Button>
      </DialogFooter>
    </Dialog>
  );
}

// The new-sod date the assessment was given, and how much of the lawn it covers when that is on file.
function SodRow({ sod }) {
  if (!sod) return null;
  const covers = { whole: "(whole lawn)", part: `(${sod.area || "part of the lawn"} only)` }[sod.covers];
  return <Row label="Sod laid on">{[formatETDateOnly(sod.laid_on, { month: "short", day: "numeric", year: "numeric" }), covers].filter(Boolean).join(" ")}</Row>;
}

function LawnTechView({ contract }) {
  const findings = Array.isArray(contract?.diagnosis?.findings) ? contract.diagnosis.findings : [];
  if (!findings.length) {
    return (
      <>
        <SodRow sod={contract?.new_sod} />
        <div className="text-[14px] text-zinc-500">
          {contract?.cards ? "Everything found is on the photo cards in the report." : "No defensible findings — the report released in minimal mode."}
        </div>
      </>
    );
  }
  return (
    <div className="space-y-3">
      <SodRow sod={contract.new_sod} />
      {findings.map((f, i) => (
        <div key={f.finding_id || i} className="border border-hairline border-zinc-200 rounded-[14px] p-3">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[15px] text-zinc-900">{f.name}</span>
            <Badge tone="neutral">{f.severity || "—"}</Badge>
            <Badge tone="neutral">{f.confidence || "—"} confidence</Badge>
          </div>
          {f.confirmation_step ? (
            <div className="mt-1.5 text-[14px] text-zinc-600"><span className="text-zinc-500">Verify on-site:</span> {f.confirmation_step}</div>
          ) : null}
          {Array.isArray(f.observed_evidence) && f.observed_evidence.length ? (
            <div className="mt-1 text-[14px] text-zinc-600"><span className="text-zinc-500">Evidence:</span> {f.observed_evidence.join("; ")}</div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function PestTechView({ techView }) {
  if (!techView) return null;
  const safety = techView.safety || {};
  const safetyFlags = [
    safety.venomous && "Venomous",
    safety.stinging && "Stinging",
    safety.disease_vector && "Disease vector",
    safety.structural_threat && "Structural threat",
  ].filter(Boolean);
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[15px] text-zinc-900">{techView.identification?.label || "No library match"}</span>
        <Badge tone="neutral">{techView.identification?.confidence || "—"} confidence</Badge>
        {techView.identification?.contested ? <Badge tone="neutral">contested across photos</Badge> : null}
        {safetyFlags.map((f) => <Badge key={f} tone="alert">{f}</Badge>)}
      </div>
      <Row label="Service line">{techView.service?.label} {techView.service?.inspection_required ? "(inspection first)" : ""}</Row>
      <Row label="Urgency">{techView.urgency}</Row>
      {techView.tech_notes ? (
        <div>
          <div className="text-[14px] font-medium text-zinc-500 mb-1">Tech notes</div>
          <div className="text-[14px] text-zinc-700">{techView.tech_notes}</div>
        </div>
      ) : null}
      {Array.isArray(techView.differentials) && techView.differentials.length ? (
        <div>
          <div className="text-[14px] font-medium text-zinc-500 mb-1">Differentials</div>
          {techView.differentials.map((d) => (
            <div key={d.slug} className="text-[14px] text-zinc-700 mb-1"><span className="text-zinc-900">{d.label}:</span> {d.tech_notes}</div>
          ))}
        </div>
      ) : null}
      {Array.isArray(techView.observations) && techView.observations.length ? (
        <div>
          <div className="text-[14px] font-medium text-zinc-500 mb-1">Model observations (internal)</div>
          {techView.observations.map((o, i) => <div key={i} className="text-[14px] text-zinc-600 mb-1">{o}</div>)}
        </div>
      ) : null}
    </div>
  );
}

// The scrolling box an element sits in (the sheet body).
function scrollParent(node) {
  let el = node.parentElement;
  while (el && !/auto|scroll/.test(getComputedStyle(el).overflowY)) el = el.parentElement;
  return el;
}

const PREVIEW_MIN_HEIGHT = 480;

// Report tab for a type with a customer report page: that page itself, in
// staff preview mode, so what staff review is what the customer gets. It runs
// edge to edge and fills the sheet below the tabs, so the report scrolls and
// the sheet around it does not.
function ReportPreview({ type, id }) {
  const frameRef = useRef(null);
  const [height, setHeight] = useState(PREVIEW_MIN_HEIGHT);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const box = scrollParent(frame);
    if (!box) return undefined;
    const fit = () => {
      const top = frame.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      setHeight(Math.max(PREVIEW_MIN_HEIGHT, Math.round(box.clientHeight - top)));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  return (
    <iframe
      ref={frameRef}
      title="Customer report preview"
      src={`/${type}-report/${encodeURIComponent(id)}?adminPreview=1`}
      style={{ height }}
      className="block -mx-5 -mb-5 w-[calc(100%+2.5rem)] max-w-none border-0 border-t border-hairline border-zinc-200 bg-white"
    />
  );
}

const TREE_SHRUB_STATUS_LABELS = {
  strong: "Strong",
  healthy: "Healthy",
  watch: "Watch",
  needs_attention: "Needs attention",
  tracking: "Tracking",
};

// Admin-side tree & shrub report: there is no customer report page for this
// type yet, so this is the whole "report" — the five 0-100 health scores
// with their status, and the observation paragraph from the photo that
// drives the worst signal.
function TreeShrubReportView({ techView }) {
  const categories = techView?.categories || [];
  return (
    <div className="space-y-3">
      <div className="text-[14px] text-zinc-600 border border-hairline border-zinc-200 rounded-[14px] p-3 bg-zinc-50">
        No customer report for tree &amp; shrub yet — this view is admin-only, so Get link and Send report are unavailable. Follow up with the customer directly.
      </div>
      <Row label="Overall health">{techView?.scores?.overallScore != null ? `${techView.scores.overallScore}/100` : null}</Row>
      <Row label="Worst signal">{techView?.worst_signal?.label || "No flagged signals"}</Row>
      {categories.map((c) => (
        <div key={c.key} className="border border-hairline border-zinc-200 rounded-[14px] p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[15px] text-zinc-900">{c.label}</span>
            <span className="text-[14px] text-zinc-600 tabular-nums">
              {c.score != null ? `${c.score}/100` : "—"} · {TREE_SHRUB_STATUS_LABELS[c.status] || c.status}
            </span>
          </div>
        </div>
      ))}
      {techView?.observations ? (
        <div>
          <div className="text-[14px] text-zinc-500 mb-1">Model observations</div>
          <div className="text-[14px] text-zinc-700">{techView.observations}</div>
        </div>
      ) : null}
    </div>
  );
}

// Tree & shrub tech view: the flagged findings (signals, never a confirmed
// pest/disease), the admin next step, scoring coverage, and each photo's own
// observation paragraph beside its own worst signal.
// The server always sends tech_view for this type, filled over defaults
// (treeShrubTechView), so no per-field fallbacks here.
function TreeShrubTechView({ techView }) {
  const findings = techView.findings;
  return (
    <div className="space-y-3">
      <Row label="AI summary">{techView.ai_summary}</Row>
      <Row label="Suggested next step">{techView.suggested_customer_action}</Row>
      <Row label="Photos scored">{techView.photo_count != null ? `${techView.scored_count ?? 0} of ${techView.photo_count}` : null}</Row>
      {findings.map((f) => (
        <div key={f.key} className="border border-hairline border-zinc-200 rounded-[14px] p-3">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[15px] text-zinc-900">{f.label}</span>
            <Badge tone="neutral">{f.status}</Badge>
            {f.score != null ? <Badge tone="neutral">{f.score}/100</Badge> : null}
          </div>
          {f.detail ? <div className="mt-1 text-[14px] text-zinc-600">{f.detail}</div> : null}
        </div>
      ))}
      <TreeShrubPhotoObservations entries={techView.photo_observations} />
    </div>
  );
}

// Each scored photo's own observation paragraph, in upload order. The merge
// takes the worst signal across photos, so a clean overview and a flagged
// close-up can read differently — both are kept.
function TreeShrubPhotoObservations({ entries = [] }) {
  if (!entries.length) return null;
  return (
    <div>
      <div className="text-[14px] text-zinc-500 mb-1">Observations by photo</div>
      {entries.map((entry) => (
        <div key={entry.index} className="text-[14px] text-zinc-700 mb-1">
          <span className="text-zinc-900">Photo {entry.index + 1}{entry.worst_signal ? ` · ${entry.worst_signal.replace(/_/g, " ")}` : ""}:</span>{" "}
          {entry.observations || "—"}
        </div>
      ))}
    </div>
  );
}

// Details-tab funnel timeline (unlock → first view → report sent → link
// expiry). Only funnel types have these columns; tree & shrub has no funnel
// and no report, so its panels render no timeline.
function FunnelTimelineRows({ assessment }) {
  return (
    <>
      <Row label="Unlocked">{dateTimeET(assessment.claimed_at)}</Row>
      <Row label="First viewed">{dateTimeET(assessment.report_first_viewed_at)}</Row>
      <Row label="Report sent">{dateTimeET(assessment.last_sent_at)}</Row>
      <Row label="Link expires">{dateTimeET(assessment.report_expires_at)}</Row>
    </>
  );
}

// Report tab for a type with a customer report page: the edits staff may
// make, then the page as the customer gets it.
function CustomerReport({ type, data, onChanged }) {
  return (
    <>
      <ReportEdits type={type} data={data} onChanged={onChanged} />
      {/* A save stamps edited_at, so the frame is a new one and loads the page with the saved edits. */}
      <ReportPreview key={data.edits?.edited_at || "unedited"} type={type} id={data.assessment.id} />
    </>
  );
}

// Report / Tech tab content (and the Details-tab funnel timeline) per
// assessment type — one lookup instead of a type branch per tab. Unknown
// types fall back to the lawn panels (the page only ever opens known types).
const TYPE_PANELS = {
  lawn: {
    report: (data, onChanged) => <CustomerReport type="lawn" data={data} onChanged={onChanged} />,
    tech: (data) => <LawnTechView contract={data.tech_view?.contract} />,
    timeline: (assessment) => <FunnelTimelineRows assessment={assessment} />,
  },
  pest: {
    report: (data, onChanged) => <CustomerReport type="pest" data={data} onChanged={onChanged} />,
    tech: (data) => <PestTechView techView={data.tech_view} />,
    timeline: (assessment) => <FunnelTimelineRows assessment={assessment} />,
  },
  tree_shrub: {
    report: (data) => <TreeShrubReportView techView={data.tech_view} />,
    tech: (data) => <TreeShrubTechView techView={data.tech_view} />,
    timeline: () => null,
  },
};

// The office's ways to share the report by hand, and to link the assessment to a lead or customer.
function LinkActions({ type, id, assessment, onMinted, onLink }) {
  const [copied, setCopied] = useState(false);
  const [minting, setMinting] = useState(false);

  const copyLink = async () => {
    if (!assessment.report_url) return;
    await navigator.clipboard?.writeText(assessment.report_url);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  // Phone-only prospects have no email to send to — mint the link without
  // sending anything and put it on the clipboard for a manual text/read-out.
  const generateLink = async () => {
    if (minting) return;
    setMinting(true);
    try {
      const r = await adminFetch(`/admin/photo-assessments/${type}/${id}/generate-link`, { method: "POST" });
      const body = r.ok ? await r.json() : null;
      if (body?.reportUrl) {
        try {
          await navigator.clipboard?.writeText(body.reportUrl);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          // Clipboard can be denied — the link is minted either way and
          // shows via the reloaded detail's Copy link.
        }
        onMinted();
      }
    } finally {
      setMinting(false);
    }
  };

  return (
    <>
      {assessment.report_url
        ? <Button onClick={copyLink}>{copied ? "Copied" : "Copy"}</Button>
        : assessment.can_release === true ? <Button onClick={generateLink} disabled={minting}>{copied ? "Copied" : minting ? "Getting link…" : "Get link"}</Button> : null}
      <Button onClick={onLink}>Link…</Button>
    </>
  );
}

export default function PhotoAssessmentDetailSheet({ open, type, id, onClose, onChanged, readOnly }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState("report");
  const [showSend, setShowSend] = useState(false);
  const [showLink, setShowLink] = useState(false);

  const load = useCallback(async () => {
    if (!open || !type || !id) return;
    setLoading(true);
    try {
      const r = await adminFetch(`/admin/photo-assessments/${type}/${id}`);
      setData(r.ok ? await r.json() : null);
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [open, type, id]);

  useEffect(() => { setTab("report"); load(); }, [load]);

  const assessment = data?.assessment;
  const stage = assessment ? stageOf(assessment) : null;
  // The server computes can_release with the SAME gate generate-link /
  // send-report enforce (releasable status, claimed public-funnel rows only,
  // and a type that has a customer report page — never tree & shrub yet).
  const canRelease = assessment?.can_release === true;
  const panels = TYPE_PANELS[type] ?? TYPE_PANELS.lawn;
  const contactName = assessment ? [assessment.contact?.first_name, assessment.contact?.last_name].filter(Boolean).join(" ") : "";

  return (
    <Sheet open={open} onClose={onClose} width="lg" ariaLabel={`${TYPE_LABELS[type] || 'Assessment'} details`}>
      <SheetHeader>
        <div className="flex flex-col gap-3 min-w-0">
          <div className="flex items-start justify-between gap-2 min-w-0">
            <div className="min-w-0">
              <div className="text-[16px] font-semibold text-zinc-900">{TYPE_LABELS[type] || "Assessment"}{contactName ? ` — ${contactName}` : ""}</div>
              {assessment ? (
                <div className="flex items-center gap-2 mt-1 flex-wrap">
                  <Badge tone={stage.key === "sent" ? "strong" : "neutral"}>{stage.label}</Badge>
                  <span className="text-[14px] text-zinc-500">{assessment.headline}</span>
                </div>
              ) : null}
            </div>
            <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close" className="shrink-0">Close</Button>
          </div>
          {assessment && (canRelease || !readOnly) ? (
            <div className="flex md:flex-wrap items-center gap-2 u-mobile-slider u-action-row" role="group" aria-label="Assessment actions">
              {canRelease ? <Button onClick={() => setShowSend(true)}>Send</Button> : null}
              {readOnly ? null : (
                <LinkActions key={`${type}:${id}`} type={type} id={id} assessment={assessment} onMinted={() => { load(); onChanged?.(); }} onLink={() => setShowLink(true)} />
              )}
            </div>
          ) : null}
        </div>
      </SheetHeader>
      <SheetBody>
        {loading || !assessment ? (
          <div className="text-[14px] text-zinc-500 p-4">{loading ? "Loading…" : "Could not load this assessment."}</div>
        ) : (
          <Tabs value={tab} onValueChange={setTab}>
            <TabList scrollable aria-label="Assessment sections">
              <Tab value="report">Report</Tab>
              <Tab value="tech">Tech</Tab>
              <Tab value="photos">Photos ({data.photos?.length || 0})</Tab>
              <Tab value="details">Details</Tab>
            </TabList>
            <TabPanel value="report" className="pt-3">{panels.report(data, () => { load(); onChanged(); })}</TabPanel>
            <TabPanel value="tech" className="pt-3">{panels.tech(data)}</TabPanel>
            <TabPanel value="photos" className="pt-3">
              {data.photos?.length ? (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {data.photos.map((p) => (
                    p.url
                      ? <a key={p.id} href={p.url} target="_blank" rel="noreferrer"><img src={p.url} alt={`Assessment photo ${p.photo_index + 1}`} className="w-full h-36 object-cover rounded-[10px] border border-hairline border-zinc-200" /></a>
                      : <div key={p.id} className="w-full h-36 rounded-[10px] border border-hairline border-zinc-200 bg-zinc-50 flex items-center justify-center text-[14px] text-zinc-500">No stored image</div>
                  ))}
                </div>
              ) : (
                <div className="text-[14px] text-zinc-500">No photos stored for this assessment.</div>
              )}
            </TabPanel>
            <TabPanel value="details" className="pt-3">
              <Row label="Contact">{contactName}</Row>
              <Row label="Email">{assessment.contact?.email}</Row>
              <Row label="Phone">{assessment.contact?.phone}</Row>
              <Row label="Address">{assessment.address ? [assessment.address.line1, assessment.address.city, assessment.address.zip].filter(Boolean).join(", ") : "—"}</Row>
              <Row label="Prospect note">{assessment.prospect_note}</Row>
              <Row label="Source">{assessment.source}</Row>
              <Row label="Created">{dateTimeET(assessment.created_at)}</Row>
              {panels.timeline(assessment)}
              <Row label="Lead">{data.lead ? `${[data.lead.first_name, data.lead.last_name].filter(Boolean).join(" ")} (${data.lead.status})` : "—"}</Row>
              <Row label="Customer">{data.customer ? [data.customer.first_name, data.customer.last_name].filter(Boolean).join(" ") : "—"}</Row>
            </TabPanel>
          </Tabs>
        )}
      </SheetBody>

      <SendReportDialog
        open={showSend}
        onClose={() => setShowSend(false)}
        type={type}
        id={id}
        data={data}
        contactLocked={readOnly}
        onSent={() => { load(); onChanged?.(); }}
      />
      <LinkDialog
        open={showLink}
        onClose={() => setShowLink(false)}
        type={type}
        id={id}
        allowLead={!assessment || assessment.source !== "public_funnel" || !!assessment.claimed_at}
        onLinked={() => { load(); onChanged(); }}
      />
    </Sheet>
  );
}
