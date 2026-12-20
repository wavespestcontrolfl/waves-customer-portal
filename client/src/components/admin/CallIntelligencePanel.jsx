// client/src/components/admin/CallIntelligencePanel.jsx
// Per-call review surface for the Calls tab (V2 zinc system + components/ui).
//
// Reads GET /admin/call-recordings/calls/:id/intelligence — one normalized
// object built from what the pipeline already persisted — and lets the
// office act on it without replaying the recording:
//   - summary, outcome, intent, appointment, prices, objections;
//   - the honest processing state (queued / processing / complete / failed,
//     with the reason) instead of a green tick inferred from a transcript;
//   - evidence-linked commitments: what Waves promised and what the caller
//     agreed to, each confirmable, dismissable, markable done, or editable —
//     a human verdict survives every reprocess; "Jump" hands the quote to
//     the transcript so it can be checked in seconds;
//   - whether a promise was kept (the later record that fulfilled it, with
//     the basis of the match — never a summary's say-so);
//   - the customer link with its source (generated vs set by a person) and
//     a way to repoint it;
//   - recordings that arrived after processing, adoptable in one click;
//   - later outcomes (lead, estimate, visit, invoice) as associations;
//   - the call sound check's notes (caller mood, talk-over, rushed, risky claim).
import { renderWithDidYouMean } from "./DidYouMean";
import { useEffect, useRef, useState } from "react";
import { Badge, Button, Input, Select, cn } from "../ui";
import { adminFetch } from "../../utils/admin-fetch";
import { etDatetimeLocalToISO, etDatetimeLocalValue, formatETDateTime } from "../../lib/timezone";

const PHASE_LABEL = {
  queued: "Queued",
  waiting_for_recording: "Waiting for recording",
  processing: "Processing",
  complete: "Complete",
  failed_retrying: "Failed — retrying",
  failed: "Failed",
  unknown: "Unknown state",
};

const KIND_LABEL = {
  send_estimate: "Send estimate",
  send_appointment_confirmation: "Send appointment confirmation",
  callback: "Call back",
  send_report: "Send report",
  send_paperwork: "Send paperwork",
  technician_follow_up: "Technician follow-up",
  schedule_visit: "Schedule visit",
  send_photos: "Send photos",
  confirm_date: "Confirm date",
  call_back: "Call us back",
  provide_info: "Provide info",
  make_payment: "Make payment",
  other: "Other",
};

const WAVES_KINDS = ["send_estimate", "send_appointment_confirmation", "callback", "send_report", "send_paperwork", "technician_follow_up", "schedule_visit", "other"];
const CUSTOMER_KINDS = ["send_photos", "confirm_date", "call_back", "provide_info", "make_payment", "other"];

// Shared ET formatter (lib/timezone.js — the client companion of the
// server's datetime-et); only the null / unparseable guard is local.
function fmtWhen(value) {
  if (!value) return null;
  if (Number.isNaN(new Date(value).getTime())) return String(value);
  return formatETDateTime(value, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function humanize(value) {
  return value ? String(value).replace(/_/g, " ") : null;
}

// One service_request.prices[] entry (schema 1.13.0) as a compact
// "Agent/Caller: amount unit · caller response · tier" fragment. The
// Agent/Caller label (codex #4722 r2 P2) comes from stated_by, defaulting
// to Agent when absent, so a competitor/online price the CALLER mentioned
// is never mistaken for a Waves quote.
function formatPriceEntry(p) {
  if (!p) return null;
  const amount = p.amount_usd != null
    ? (p.amount_max_usd != null ? `$${p.amount_usd}-$${p.amount_max_usd}` : `$${p.amount_usd}`)
    : null;
  const rest = [amount, humanize(p.unit), humanize(p.caller_response), p.tier_mentioned ? humanize(p.tier_mentioned) : null].filter(Boolean).join(" · ");
  if (!rest) return null;
  return `${p.stated_by === "caller" ? "Caller" : "Agent"}: ${rest}`;
}

function Row({ label, children }) {
  if (children == null || children === "" || (Array.isArray(children) && !children.length)) return null;
  return (
    <div className="flex gap-2 text-14 md:text-12">
      <span className="w-28 shrink-0 text-ink-tertiary">{label}</span>
      <span className="text-ink-secondary min-w-0 break-words">{children}</span>
    </div>
  );
}

const SOUND_SKIP_LABEL = {
  too_long: "recording too long",
  not_mp3: "recording not in the usual format",
  not_twilio_url: "recording not from the phone system",
  already_heard: "this recording was already checked",
};

// The call sound check (server/services/call-sound-check.js): a model listened to the recording and noted what a
// transcript cannot show. The intelligence route is admin-only. Notes, never a verdict.
export function SoundCheckRows({ check }) {
  if (!check) return null;
  // A claim is saved before the model is asked. A job that stops mid-call leaves it for good (one attempt per
  // recording), so this never claims the check is still running.
  if (check.status === "started") return <Row label="Sound check">{["check started", fmtWhen(check.at), "no result saved"].filter(Boolean).join(" · ")}</Row>;
  if (check.status === "failed") return <Row label="Sound check">could not check this call</Row>;
  if (check.status === "skipped") return <Row label="Sound check">{`not checked: ${SOUND_SKIP_LABEL[check.reason] || humanize(check.reason) || "skipped"}`}</Row>;
  if (check.no_conversation) return <Row label="Sound check">no conversation heard</Row>;
  const mood = [check.caller_tone_start, check.caller_tone_end].filter(Boolean).join(" → ");
  const staff = [
    check.talk_over_count != null ? `talked over the caller ${check.talk_over_count} ${check.talk_over_count === 1 ? "time" : "times"}` : null,
    check.agent_sounded_rushed === true ? "sounded rushed" : check.agent_sounded_rushed === false ? "did not sound rushed" : null,
  ].filter(Boolean).join(" · ");
  return (
    <>
      <Row label="Caller mood">{[mood || null, check.caller_upset === true ? "upset at some point" : null].filter(Boolean).join(" · ")}</Row>
      <Row label="Staff">{staff}</Row>
      {check.risky_claim?.flag === true && (
        <Row label="Risky claim"><span className="text-alert-fg">{check.risky_claim.what || "flagged"}</span></Row>
      )}
    </>
  );
}

export function SoundCheckRecoveryRows({ recovery }) {
  if (!recovery || recovery.status !== "done" || recovery.no_spelling_heard) return null;
  const parts = [
    recovery.spelled_email_note ? `email: ${recovery.spelled_email_note}` : null,
    recovery.spelled_street_note ? `street: ${recovery.spelled_street_note}` : null,
    recovery.confidence ? `confidence: ${recovery.confidence}` : null,
  ].filter(Boolean);
  if (!parts.length) return null;
  return <Row label="Audio spelling">{`${parts.join(" · ")} (advisory)`}</Row>;
}

export function commitmentStatusTone(c) {
  if (c.status === "fulfilled") return "strong";
  if (c.status === "dismissed") return "neutral";
  return (c.effective_due_at || c.due_at) && new Date(c.effective_due_at || c.due_at).getTime() < Date.now() ? "alert" : "neutral";
}

// `onCallChanged` fires after a correction that changes the CALL ROW itself
// (a relink / unlink, an adopted recording) so the parent list can reload
// the row — its audio player and transcript would otherwise keep showing
// the superseded recording beside the new intelligence (Codex r7 P1).
// `refreshKey` changes whenever the parent's call row was reloaded with a
// different processing state (a Reprocess, the sweep finishing): an OPEN
// panel reloads with it, so its summary, commitments and next action never
// lag the transcript beside them (Codex r9 P1).
export default function CallIntelligencePanel({ callId, onJumpToQuote, onPlayAt, onCallChanged, refreshKey = null, defaultOpen = false }) {
  const [open, setOpen] = useState(defaultOpen);
  // A deep link that lands on an already-mounted list (the hash changed to
  // another call) must still open this panel; useState only reads the prop
  // on mount. A later false never closes what the operator opened.
  useEffect(() => { if (defaultOpen) setOpen(true); }, [defaultOpen]);
  const [state, setState] = useState({ status: "idle", data: null, error: null });
  const [busy, setBusy] = useState(null);
  const [notice, setNotice] = useState(null);
  const [editing, setEditing] = useState(null); // { id, description, due_at }
  const [adding, setAdding] = useState(null); // { party, kind, description, due_at }
  const [relink, setRelink] = useState(null); // { query, results }
  const loadSeq = useRef(0);
  const load = async () => {
    const seq = ++loadSeq.current;
    setState((s) => ({ ...s, status: "loading", error: null }));
    const next = await adminFetch(`/admin/call-recordings/calls/${encodeURIComponent(callId)}/intelligence`).then(
      (body) => ({ status: "ready", data: body.intelligence, error: null, canEdit: body.features?.commitments === true, isAdmin: body.features?.admin === true }),
      (err) => ({ status: "error", data: null, error: err.message || "Could not load call intelligence." }),
    );
    if (seq === loadSeq.current) setState(next);
  };

  useEffect(() => { if (open && state.status === "idle") load(); }, [open, state.status]);
  // The parent's row moved on, so what was loaded is old. An open panel shows it until the new pass lands.
  const seenKey = useRef(refreshKey);
  useEffect(() => {
    if (seenKey.current === refreshKey) return;
    seenKey.current = refreshKey;
    loadSeq.current += 1;
    setState((s) => ({ ...s, status: "idle", data: open ? s.data : null }));
  }, [refreshKey]);

  // Each customer search carries its sequence number; a response that is
  // not the latest is dropped, so buttons never name customers from an
  // obsolete query (Codex r8 P2).
  const searchSeq = useRef(0);

  // A recording can be adopted while its pass still waits, or be refused (409) because another pass runs.
  const act = async (label, fn) => {
    if (busy) return;
    setBusy(label);
    setNotice(null);
    try {
      const answer = await fn();
      await load();
      if (label === "adopt" || label === "relink" || label === "unlink") await onCallChanged?.();
      if (answer?.warning || answer?.error) setNotice({ tone: "alert", text: answer.warning || answer.error });
    } catch (err) {
      setNotice({ tone: "alert", text: err.message || "That change did not save." });
      if (err.status === 409) await Promise.all([load(), onCallChanged?.()]);
    } finally {
      setBusy(null);
    }
  };

  const patchCommitment = (id, payload) =>
    adminFetch(`/admin/call-recordings/commitments/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ ...payload, expected_at: state.data?.commitments?.find((row) => row.id === id)?.updated_at }) });

  const view = state.data;
  // Off gate: reads still render what was recorded; writes are not offered.
  const canEdit = state.canEdit !== false;
  // Customer relink and recording adoption are admin-only on the server.
  const isAdmin = state.isAdmin === true;

  return (
    <div className="mt-1.5 ml-8 bg-zinc-50 border-hairline rounded-md" id={`call-intel-${callId}`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 p-2 text-left u-focus-ring min-h-11 sm:min-h-0"
        aria-expanded={open}
      >
        <span className="text-13 md:text-11 text-ink-tertiary font-medium">Call intelligence</span>
        <span aria-hidden className="text-12 text-ink-tertiary">{open ? "▾" : "▸"}</span>
      </button>

      {open && state.status === "loading" && (
        <div className="px-2 pb-2 text-13 md:text-12 text-ink-tertiary" role="status" aria-live="polite">Loading…</div>
      )}
      {open && state.status === "error" && (
        <div className="px-2 pb-2 text-13 md:text-12 text-alert-fg" role="alert">
          {state.error}{" "}
          <button type="button" className="underline u-focus-ring" onClick={load}>Retry</button>
        </div>
      )}

      {open && view && (
        <div className="px-2 pb-2 space-y-3">
          {notice && (
            <div className={cn("text-13 md:text-12", notice.tone === "alert" ? "text-alert-fg" : "text-ink-secondary")} role="status" aria-live="polite">
              {notice.text}
            </div>
          )}

          {/* Processing truth */}
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={view.processing.phase === "failed" ? "alert" : view.processing.phase === "complete" ? "strong" : "neutral"} dot>
              {PHASE_LABEL[view.processing.phase] || view.processing.phase}
            </Badge>
            {view.processing.review_status && (view.processing.review_status === "open" || view.processing.review_status === "in_progress") && (
              <Badge tone="alert">Needs review</Badge>
            )}
            {view.processing.generation != null && (
              <span className="text-12 md:text-11 text-ink-tertiary">pass {view.processing.generation}</span>
            )}
            {view.processing.timings?.total_ms != null && (
              <span className="text-12 md:text-11 text-ink-tertiary">{Math.round(view.processing.timings.total_ms / 1000)}s</span>
            )}
          </div>
          {view.processing.detail && (
            <div className="text-13 md:text-12 text-ink-secondary">{view.processing.detail}</div>
          )}
          {Array.isArray(view.processing.validation_errors) && view.processing.validation_errors.length > 0 && (
            <div className="text-13 md:text-12 text-ink-tertiary">
              Extraction schema issues: {view.processing.validation_errors.map((e) => `${e.instancePath || ""} ${e.message || ""}`.trim()).join("; ")}
            </div>
          )}

          {/* Summary + facts */}
          {view.summary && <p className="text-14 md:text-12 text-ink-primary leading-relaxed">{view.summary}</p>}
          <div className="space-y-0.5">
            <Row label="Outcome">
              {[humanize(view.outcome.disposition), view.outcome.recommended_disposition && `suggested: ${humanize(view.outcome.recommended_disposition)}`, humanize(view.outcome.call_nature)].filter(Boolean).join(" · ")}
            </Row>
            <Row label="Intent">
              {[humanize(view.intent.primary_service_category), view.intent.specific_service_name, humanize(view.intent.service_intent), humanize(view.intent.urgency)].filter(Boolean).join(" · ")}
            </Row>
            <Row label="Pests">{view.intent.pests_observed.map(humanize).join(", ")}</Row>
            {view.caller?.caller_id_disclaimed === true && (
              <Row label="Caller ID">
                <span className="text-alert-fg">
                  {["Not caller's own number", view.caller.phone_note].filter(Boolean).join(" — ")}
                </span>
              </Row>
            )}
            <Row label="Property">{[view.property.address, humanize(view.property.property_type), view.property.pets_on_property ? `pets: ${view.property.pet_notes || "yes"}` : null].filter(Boolean).join(" · ")}</Row>
            <Row label="Appointment">
              {view.appointment.status && view.appointment.status !== "none"
                ? [humanize(view.appointment.status), fmtWhen(view.appointment.confirmed_start_at), view.appointment.preferred_time_of_day && `prefers ${view.appointment.preferred_time_of_day}`].filter(Boolean).join(" · ")
                : null}
            </Row>
            <Row label="Price">
              {view.prices.quoted_price_usd != null
                ? `$${view.prices.quoted_price_usd} (${humanize(view.prices.quote_type)})`
                : view.prices.quote_promised ? "estimate promised" : view.prices.quote_requested ? "quote requested" : null}
            </Row>
            {Array.isArray(view.prices.list) && view.prices.list.length > 1 && (
              <Row label="All prices">{view.prices.list.map(formatPriceEntry).filter(Boolean).join("; ")}</Row>
            )}
            <Row label="Objections">{view.objections.join("; ")}</Row>
            <Row label="Buying signals">{view.buying_signals.join("; ")}</Row>
            <Row label="Lead quality">{[humanize(view.outcome.lead_quality), humanize(view.outcome.sentiment), view.confidence?.overall != null && `confidence ${Math.round(view.confidence.overall * 100)}%`].filter(Boolean).join(" · ")}</Row>
            <SoundCheckRows check={view.sound_check} />
            <SoundCheckRecoveryRows recovery={view.sound_check_recovery} />
          </div>

          {/* Next action */}
          {view.next_action && (
            <div className="text-14 md:text-12 text-ink-primary">
              <span className="text-ink-tertiary">Next: </span>
              {view.next_action.action}
              {view.next_action.due_at && <span className="text-ink-tertiary"> · by {fmtWhen(view.next_action.due_at)}</span>}
              <span className="text-ink-tertiary"> · {view.next_action.owner}</span>
            </div>
          )}

          {/* Customer link */}
          <div className="text-14 md:text-12 flex flex-wrap items-center gap-2">
            <span className="text-ink-tertiary">Customer:</span>
            <span className="text-ink-secondary">{view.links.customer_name || (view.links.customer_id ? view.links.customer_id : "not linked")}</span>
            <Badge tone={view.links.customer_link.source === "human" ? "strong" : "neutral"}>
              {view.links.customer_link.source === "human" ? "set by office" : view.links.customer_link.source === "generated" ? "generated" : "none"}
            </Badge>
            {isAdmin && (
              <Button size="sm" variant="secondary" onClick={() => setRelink(relink ? null : { query: "", results: [] })} aria-label="Change linked customer">
                {relink ? "Cancel" : "Change"}
              </Button>
            )}
          </div>
          {relink && (
            <div className="space-y-1.5">
              <Input
                aria-label="Search customers by name or phone"
                placeholder="Search customers by name or phone"
                value={relink.query}
                onChange={async (e) => {
                  const query = e.target.value;
                  setRelink((r) => ({ ...r, query }));
                  // A query too short to search shows NO results: stale
                  // buttons from the previous query could relink the call
                  // to a customer the field no longer names (Codex r7 P2).
                  const seq = ++searchSeq.current;
                  if (query.trim().length < 2) { setRelink((r) => (r ? { ...r, results: [] } : r)); return; }
                  try {
                    const body = await adminFetch(`/admin/customers?search=${encodeURIComponent(query.trim())}&limit=8&suggest=1&view=compact`);
                    if (seq !== searchSeq.current) return;
                    const results = Array.isArray(body?.customers) ? body.customers : Array.isArray(body) ? body : [];
                    setRelink((r) => (r ? { ...r, results } : r));
                  } catch (err) {
                    if (seq !== searchSeq.current) return;
                    setNotice({ tone: "alert", text: err.message || "Customer search failed." });
                  }
                }}
              />
              <div className="flex flex-wrap gap-1.5">
                {renderWithDidYouMean(relink.results, (cust) => (
                  <Button
                    key={cust.id}
                    size="sm"
                    variant="secondary"
                    disabled={!!busy}
                    onClick={() => act("relink", async () => {
                      await adminFetch(`/admin/call-recordings/calls/${encodeURIComponent(callId)}/customer`, { method: "PUT", body: JSON.stringify({ customer_id: cust.id }) });
                      setRelink(null);
                    })}
                  >
                    {[cust.firstName || cust.first_name, cust.lastName || cust.last_name].filter(Boolean).join(" ") || cust.id}
                  </Button>
                ), { style: { flexBasis: "100%" } })}
                {view.links.customer_id && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!!busy}
                    onClick={() => act("unlink", async () => {
                      await adminFetch(`/admin/call-recordings/calls/${encodeURIComponent(callId)}/customer`, { method: "PUT", body: JSON.stringify({ customer_id: null }) });
                      setRelink(null);
                    })}
                  >
                    Unlink
                  </Button>
                )}
              </div>
            </div>
          )}

          {/* Commitments */}
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-13 md:text-11 text-ink-tertiary font-medium uppercase tracking-label">Commitments</span>
              {canEdit && (
                <Button size="sm" variant="ghost" onClick={() => setAdding(adding ? null : { party: "waves", kind: "callback", description: "", due_at: "" })}>
                  {adding ? "Cancel" : "Add"}
                </Button>
              )}
            </div>
            {adding && (
              <form
                className="mt-1.5 space-y-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  act("add", async () => {
                    await adminFetch(`/admin/call-recordings/calls/${encodeURIComponent(callId)}/commitments`, {
                      method: "POST",
                      // datetime-local is a naive ET wall clock; send the instant, never the naive string.
                      body: JSON.stringify({ party: adding.party, kind: adding.kind, description: adding.description, due_at: etDatetimeLocalToISO(adding.due_at) }),
                    });
                    setAdding(null);
                  });
                }}
              >
                <div className="flex flex-wrap gap-1.5">
                  <Select aria-label="Who committed" value={adding.party} onChange={(e) => setAdding((a) => ({ ...a, party: e.target.value, kind: e.target.value === "waves" ? "callback" : "send_photos" }))}>
                    <option value="waves">Waves promised</option>
                    <option value="customer">Customer agreed</option>
                  </Select>
                  <Select aria-label="Commitment kind" value={adding.kind} onChange={(e) => setAdding((a) => ({ ...a, kind: e.target.value }))}>
                    {(adding.party === "waves" ? WAVES_KINDS : CUSTOMER_KINDS).map((k) => (
                      <option key={k} value={k}>{KIND_LABEL[k]}</option>
                    ))}
                  </Select>
                </div>
                <Input aria-label="Commitment description" required placeholder="What exactly was promised" value={adding.description} onChange={(e) => setAdding((a) => ({ ...a, description: e.target.value }))} />
                <div className="flex flex-wrap items-center gap-1.5">
                  <Input aria-label="Due date and time" type="datetime-local" value={adding.due_at} onChange={(e) => setAdding((a) => ({ ...a, due_at: e.target.value }))} />
                  <Button size="sm" type="submit" disabled={!!busy || !adding.description.trim()}>Save</Button>
                </div>
              </form>
            )}
            {view.commitments.length === 0 && !adding && (
              <div className="mt-1 text-13 md:text-12 text-ink-tertiary">No commitments were detected on this call.</div>
            )}
            <ul className="mt-1 space-y-1.5">
              {view.commitments.map((c) => {
                // Stale = not seen by the NEWEST pass that recorded commitments
                // (the max last_seen_generation over the call's AI rows) — never
                // the row's processing_generation, which a pass bumps on claim
                // before it has recorded anything (parity with the Owed queue's
                // staleAiRowSql, #3725 r15).
                const latestSeen = Math.max(...view.commitments.filter((x) => x.source === "ai" && x.last_seen_generation != null).map((x) => Number(x.last_seen_generation)), -Infinity);
                const stale = Number.isFinite(latestSeen) && c.source === "ai" && c.last_seen_generation != null && Number(c.last_seen_generation) < latestSeen;
                const isEditing = editing?.id === c.id;
                return (
                  <li key={c.id} className="border-hairline rounded-md bg-white p-2 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={c.party === "waves" ? "strong" : "neutral"}>{c.party === "waves" ? "Waves" : "Customer"}</Badge>
                      <span className="text-13 md:text-11 text-ink-tertiary">{KIND_LABEL[c.kind] || humanize(c.kind)}</span>
                      <Badge tone={commitmentStatusTone(c)} dot>{c.status}</Badge>
                      <Badge tone="neutral">{c.source === "human" ? "office" : c.human_state ? `AI · ${c.human_state}` : "AI"}</Badge>
                      {stale && <span className="text-12 md:text-11 text-ink-tertiary">not detected on pass {latestSeen}</span>}
                      {c.confidence != null && c.source !== "human" && (
                        <span className="text-12 md:text-11 text-ink-tertiary">{Math.round(c.confidence * 100)}%</span>
                      )}
                    </div>
                    {isEditing ? (
                      <form
                        className="space-y-1.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          act("edit", async () => {
                            await patchCommitment(c.id, { action: "edit", description: editing.description, due_at: etDatetimeLocalToISO(editing.due_at) });
                            setEditing(null);
                          });
                        }}
                      >
                        <Input aria-label="Edit description" required pattern=".*\S.*" value={editing.description} onChange={(e) => setEditing((s) => ({ ...s, description: e.target.value }))} />
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Input aria-label="Edit due date" type="datetime-local" value={editing.due_at} onChange={(e) => setEditing((s) => ({ ...s, due_at: e.target.value }))} />
                          <Button size="sm" type="submit" disabled={!!busy}>Save</Button>
                          <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
                        </div>
                      </form>
                    ) : (
                      <div className="text-14 md:text-12 text-ink-primary">
                        {c.description}
                        {(c.effective_due_at || c.due_at) && <span className="text-ink-tertiary"> · due {fmtWhen(c.effective_due_at || c.due_at)}{c.due_basis === "suggested" ? " (suggested)" : ""}</span>}
                      </div>
                    )}
                    {c.status === "fulfilled" && c.fulfillment && (
                      <div className="text-13 md:text-12 text-ink-secondary">
                        Kept: {humanize(c.fulfillment.kind)}{c.fulfillment.matched_at ? ` on ${fmtWhen(c.fulfillment.matched_at)}` : ""}
                        <span className="text-ink-tertiary"> · {humanize(c.fulfillment.basis)}</span>
                      </div>
                    )}
                    {c.status === "open" && c.fulfillment?.strength === "association" && (
                      <div className="text-13 md:text-12 text-ink-secondary">
                        Possibly kept: {humanize(c.fulfillment.kind)}{c.fulfillment.matched_at ? ` on ${fmtWhen(c.fulfillment.matched_at)}` : ""}
                        <span className="text-ink-tertiary"> · {humanize(c.fulfillment.basis)} — same customer, not linked to this call; confirm with Mark done</span>
                      </div>
                    )}
                    {c.human_note && <div className="text-13 md:text-12 text-ink-tertiary">Note: {c.human_note}</div>}
                    {Array.isArray(c.evidence) && c.evidence.length > 0 && (
                      <ul className="space-y-0.5">
                        {c.evidence.map((e, i) => (
                          <li key={i} className="text-13 md:text-12 text-ink-secondary italic flex flex-wrap items-baseline gap-1.5">
                            <span>
                              {e.speaker ? `${e.speaker === "agent" ? "Agent" : "Caller"}: ` : ""}"{e.quote}"
                              {e.start_ms != null && <span className="not-italic text-ink-tertiary"> @{Math.floor(e.start_ms / 60000)}:{String(Math.floor((e.start_ms % 60000) / 1000)).padStart(2, "0")}</span>}
                              {e.matched === false && <span className="not-italic text-ink-tertiary"> (not found in transcript)</span>}
                            </span>
                            {e.matched !== false && onJumpToQuote && (
                              <button type="button" className="not-italic text-12 md:text-11 underline u-focus-ring" onClick={() => onJumpToQuote(e.quote)}>
                                Jump
                              </button>
                            )}
                            {e.start_ms != null && onPlayAt && (
                              <button type="button" className="not-italic text-12 md:text-11 underline u-focus-ring" onClick={() => onPlayAt(e.start_ms)}>
                                Play
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                    {!isEditing && canEdit && (
                      <div className="flex flex-wrap gap-1.5">
                        {c.status === "open" && c.human_state !== "confirmed" && (
                          <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => act("confirm", () => patchCommitment(c.id, { action: "confirm" }))}>Confirm</Button>
                        )}
                        {c.status === "open" && (
                          <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => act("fulfill", () => patchCommitment(c.id, { action: "fulfill" }))}>Mark done</Button>
                        )}
                        {c.status === "open" && (
                          <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => act("dismiss", () => patchCommitment(c.id, { action: "dismiss" }))}>Dismiss</Button>
                        )}
                        {c.status !== "open" && (
                          <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => act("reopen", () => patchCommitment(c.id, { action: "reopen" }))}>Reopen</Button>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!!busy}
                          onClick={() => setEditing({ id: c.id, description: c.description, due_at: etDatetimeLocalValue(c.due_at) })}
                        >
                          Edit
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>

          {/* Parked recordings */}
          {view.recordings.additional.length > 0 && (
            <div className="space-y-1">
              <span className="text-13 md:text-11 text-ink-tertiary font-medium uppercase tracking-label">Recordings that arrived later</span>
              {view.recordings.additional.map((r) => (
                <div key={r.recording_sid} className="flex flex-wrap items-center gap-2 text-13 md:text-12 text-ink-secondary">
                  <span>
                    {r.recording_duration_seconds != null ? `${r.recording_duration_seconds}s` : "unknown length"}
                    {r.received_at ? ` · received ${fmtWhen(r.received_at)}` : ""}
                    {r.parked_because ? ` · ${humanize(r.parked_because)}` : ""}
                    {r.quarantined_at ? (r.delete_pending ? " · quarantined, delete pending" : " · quarantined, audio deleted") : ""}
                  </span>
                  {isAdmin && !r.quarantined_at && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!!busy}
                      onClick={() => act("adopt", () => adminFetch(`/admin/call-recordings/calls/${encodeURIComponent(callId)}/adopt-recording`, { method: "POST", body: JSON.stringify({ recording_sid: r.recording_sid }) }))}
                    >
                      Use this recording & reprocess
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Later outcomes */}
          {view.outcomes && (view.outcomes.lead || view.outcomes.estimates.length || view.outcomes.appointments.length || view.outcomes.invoices.length) ? (
            <div className="space-y-0.5">
              <span className="text-13 md:text-11 text-ink-tertiary font-medium uppercase tracking-label">After the call</span>
              <Row label="Lead">{view.outcomes.lead ? `${humanize(view.outcomes.lead.status)}${view.outcomes.lead.lost_reason ? ` (${humanize(view.outcomes.lead.lost_reason)})` : ""} · ${humanize(view.outcomes.lead.basis)}` : null}</Row>
              <Row label="Estimates">{view.outcomes.estimates.map((e) => `${humanize(e.status)}${e.sent_at ? ` sent ${fmtWhen(e.sent_at)}` : ""}${e.accepted_at ? `, accepted ${fmtWhen(e.accepted_at)}` : ""} · ${humanize(e.basis)}`).join("; ")}</Row>
              <Row label="Visits">{view.outcomes.appointments.map((a) => `${humanize(a.status)} ${a.scheduled_date || ""}${a.completed_at ? " (completed)" : ""} · ${humanize(a.basis)}`).join("; ")}</Row>
              <Row label="Invoices">{view.outcomes.invoices.map((i) => `${humanize(i.status)}${i.total != null ? ` $${i.total}` : ""}${i.paid_at ? " paid" : ""} · ${humanize(i.basis)}`).join("; ")}</Row>
              {view.outcomes.revenue_cents > 0 && <Row label="Paid">{`$${(view.outcomes.revenue_cents / 100).toFixed(2)} · ${view.outcomes.basis_note}`}</Row>}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
