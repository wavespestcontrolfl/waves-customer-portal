// admin-ui-standard: v1
/**
 * Payer detail — statements, AR/aging, and operator actions (Phase 2 — P5 UI).
 *
 * Opened from the Payers list. Surfaces the NET-terms statement lane the P1–P4
 * backend already supports but nothing rendered yet: per-payer statements (with
 * aging), the close → send → reconcile lifecycle, statement-level dunning
 * controls, and the payer's AR aging.
 *
 * Read paths are gate-dark safe (return empty until GATE_PAYER_STATEMENTS is on);
 * the mutating actions surface the server's 403 ("not enabled") rather than
 * pretending to work. Tier 1 V2 — components/ui + Tailwind zinc; `alert-fg` only
 * for genuinely overdue/past-due amounts.
 */

import { useState, useEffect, useCallback, useId, useRef } from "react";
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
  Select,
  Input,
  ActionFeedback,
  Field,
} from "../../components/ui";
import { adminFetch } from "../../lib/adminFetch";
import { useAdminDialogs } from "../../hooks/useAdminDialogs";

const money = (n) =>
  n == null ? "—" : `$${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// DATE columns (period_start/end, due_date, service_date) arrive as 'YYYY-MM-DD'
// (or a midnight-UTC ISO) — render in UTC so a date never shifts a day.
const dateOnly = (v) =>
  v
    ? new Date(v).toLocaleDateString("en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      })
    : "—";

// TIMESTAMP columns (paid_at, etc.) are instants — render their Eastern calendar
// date (the portal is ET end-to-end), NOT UTC, so a 10pm-ET settle doesn't show
// the next day.
const dateInET = (v) =>
  v
    ? new Date(v).toLocaleDateString("en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
        timeZone: "America/New_York",
      })
    : "—";

const STATUS_TONE = {
  open: "neutral",
  finalized: "neutral",
  sent: "strong",
  viewed: "strong",
  processing: "neutral",
  paid: "strong",
  void: "neutral",
};
const STATUS_LABEL = {
  open: "Open (accruing)",
  finalized: "Closed",
  sent: "Sent",
  viewed: "Viewed",
  processing: "Payment processing",
  paid: "Paid",
  void: "Void",
};

const OUTSTANDING = new Set(["finalized", "sent", "viewed", "processing"]);
// Reminder controls by statement status; true means a reminder can go out now.
// A processing payment holds the chain and a failed one resumes it, so Pause
// and Stop stay available then.
const REMINDER_SEND = new Map([["sent", true], ["viewed", true], ["processing", false]]);

const parseCurrencyInput = (value) => {
  const input = String(value ?? "").trim();
  const completeCurrency = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/;
  if (!completeCurrency.test(input)) return null;
  const parsed = Number(input.replaceAll(",", ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

async function parseJsonResponse(res, fallbackError) {
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || fallbackError || `HTTP ${res.status}`);
  return data;
}

// Codes the send and reminder routes return, in plain words. A server message
// that is already a sentence passes through unchanged.
const ACTION_ERRORS = {
  no_ap_email: "This payer has no AP email. Add one, then try again.",
  suppressed: "Email to this AP address is blocked, so nothing was sent.",
  blocked: "Email to this AP address is blocked, so nothing was sent.",
  email_not_configured: "Email is not set up, so nothing was sent.",
  email_unavailable: "Email is down right now, so nothing was sent. Try again later.",
  statement_not_finalized: "Close this statement before you send it.",
  statement_not_sendable: "This statement can no longer be sent.",
  statement_not_found: "This statement is gone. Close and reopen the payer.",
  not_dunnable: "Reminders only go out for sent statements.",
  step_advanced: "A reminder just went out. Check the status before you send another.",
  chain_exhausted: "No reminders are left to send.",
  in_flight: "A reminder is already sending.",
};

function plainActionError(message) {
  if (!message) return "That did not work. Try again.";
  if (ACTION_ERRORS[message]) return ACTION_ERRORS[message];
  return /^[a-z][a-z0-9_]*$/.test(message) ? "The email did not send. Try again." : message;
}

function successText(label, d) {
  if (d?.alreadyPaid) return "This statement was already paid.";
  const delivery = d?.delivery;
  if (delivery?.skipped) return "This statement was already closed, so nothing was emailed.";
  if (delivery?.pending) return "The email is already sending. Check this statement again in a minute.";
  const to = delivery?.recipient?.email;
  return to ? `${label} to ${to}.` : `${label}.`;
}

// Where a send goes: the AP email frozen on the statement when it was closed.
// An open statement takes the payer's current email when it closes. The server
// falls back to an active payer's current email when the frozen one is blank.
function statementRecipient(statement, payer) {
  if (statement.status === "open") return payer.ap_email || "";
  let snapshot = statement.payer_snapshot;
  if (typeof snapshot === "string") {
    try { snapshot = JSON.parse(snapshot); } catch { snapshot = null; }
  }
  return snapshot?.ap_email || (payer.active === false ? "" : payer.ap_email || "");
}

const LATER_VISITS = "Later visits go on the next statement.";
const RESEND = { button: "Resend", label: "Statement sent", path: "/send", body: {}, ask: (named, to) => `Email ${named} to ${to} again?` };
// The one email action each status offers. A first delivery (finalized) sends
// `force` so a blocked/suppressed attempt can be retried after AP fixes the
// bounce — otherwise it dedupes against the terminal-blocked row forever.
// `force` is safe here: it resolves to the stable base key when nothing's
// blocked (still dedupes double-clicks) and only walks to a fresh retry key to
// escape an actual block. A sent/viewed resend stays keyless (always re-sends).
const EMAIL_ACTIONS = {
  open: { button: "Close & send", label: "Statement closed and sent", path: "/close", body: { send: true }, ask: (named, to) => `Close ${named} and email it to ${to}? ${LATER_VISITS}` },
  finalized: { button: "Send to AP", label: "Statement sent", path: "/send", body: { force: true }, ask: (named, to) => `Email ${named} to ${to}?` },
  sent: RESEND,
  viewed: RESEND,
};

const VALID_SEQUENCE_STATUSES = new Set(["active", "paused", "stopped", "completed"]);

function extractReminderSequence(data) {
  if (!data || typeof data !== "object" || !Object.prototype.hasOwnProperty.call(data, "sequence")) {
    throw new Error("Could not load reminder status.");
  }
  const seq = data.sequence;
  if (seq !== null && (typeof seq !== "object" || Array.isArray(seq) || !VALID_SEQUENCE_STATUSES.has(seq.status))) {
    throw new Error("Could not load reminder status.");
  }
  return seq;
}

export default function PayerDetailSheet({ payer, onClose, onChanged }) {
  const [tab, setTab] = useState("statements");
  const [statements, setStatements] = useState([]);
  const [ar, setAr] = useState(null);
  const [loading, setLoading] = useState(true);
  const [statementsError, setStatementsError] = useState("");
  const [arLoading, setArLoading] = useState(true);
  const [arError, setArError] = useState("");
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [openStmtId, setOpenStmtId] = useState(null);
  const statementsReqRef = useRef(0);
  const arReqRef = useRef(0);

  const loadStatements = useCallback(async () => {
    const reqId = ++statementsReqRef.current;
    setLoading(true);
    setStatementsError("");
    try {
      const r = await adminFetch(`/admin/payers/${payer.id}/statements`);
      const d = await parseJsonResponse(r);
      if (reqId !== statementsReqRef.current) return;
      if (!Array.isArray(d?.statements)) throw new Error("Could not load this payer's statements.");
      setStatements(d.statements);
    } catch (err) {
      if (reqId === statementsReqRef.current) {
        setStatementsError(err.message || "Could not load this payer's statements.");
      }
    } finally {
      if (reqId === statementsReqRef.current) setLoading(false);
    }
  }, [payer.id]);

  const loadAr = useCallback(async () => {
    const reqId = ++arReqRef.current;
    setArLoading(true);
    setArError("");
    try {
      const r = await adminFetch(`/admin/payers/${payer.id}/ar`);
      const d = await parseJsonResponse(r);
      if (reqId !== arReqRef.current) return;
      if (!d?.summary) throw new Error("Could not load this payer's balance.");
      setAr(d);
    } catch (err) {
      if (reqId === arReqRef.current) {
        setArError(err.message || "Could not load this payer's balance.");
      }
    } finally {
      if (reqId === arReqRef.current) setArLoading(false);
    }
  }, [payer.id]);

  useEffect(() => {
    setStatements([]);
    setAr(null);
    setOpenStmtId(null);
    loadStatements();
    loadAr();
    return () => {
      statementsReqRef.current += 1;
      arReqRef.current += 1;
    };
  }, [loadStatements, loadAr]);

  const refresh = useCallback(async () => {
    await Promise.all([loadStatements(), loadAr()]);
    if (onChanged) onChanged();
  }, [loadStatements, loadAr, onChanged]);

  const onPendingChange = (value) => {
    pendingRef.current = value;
    setPending(value);
  };
  const close = () => { if (!pendingRef.current) onClose(); };

  return (
    <Sheet open onClose={close} width="lg" ariaLabel={`${payer.display_name} payer details`}>
      <SheetHeader>
        <div className="flex flex-wrap w-full items-start justify-between gap-3">
          <div className="min-w-0 flex-1 break-words">
            <h2 className="text-18 leading-[1.35] font-medium text-zinc-900">{payer.display_name}</h2>
            {payer.company_name && payer.company_name !== payer.display_name && (
              <p className="text-ui-caption text-ink-secondary">{payer.company_name}</p>
            )}
            <p className="text-ui-caption text-ink-secondary mt-1">
              {payer.ap_email || "no AP email"} · {termLabel(payer.payment_terms)}
            </p>
          </div>
          <Button variant="ghost" size="sm" disabled={pending} onClick={close} aria-label="Close">Close</Button>
          {ar?.summary && !arLoading && !arError && (
            <div className="w-full sm:w-auto sm:text-right u-nums">
              <div className="text-ui-caption text-ink-secondary font-medium">Outstanding</div>
              <div className="text-18 leading-[1.35] font-medium u-nums text-zinc-900">{money(ar.summary.outstanding_total)}</div>
              {ar.summary.past_due_total > 0 && (
                <div className="text-ui-caption text-alert-fg">{money(ar.summary.past_due_total)} past due</div>
              )}
            </div>
          )}
        </div>
      </SheetHeader>
      <SheetBody className="max-md:pb-[140px]">
        <Tabs value={tab} onValueChange={setTab} variant="section">
          <TabList scrollable aria-label="Payer sections">
            <Tab value="statements" disabled={pending}>Statements</Tab>
            <Tab value="ar" disabled={pending}>Aging</Tab>
          </TabList>

          {/* Keep a payment draft across section navigation. The directory keys
              this sheet by payer; closing it or changing payer clears the draft. */}
          <TabPanel value="statements" keepMounted>
            {statementsError && <ActionFeedback error onRetry={loadStatements}>{statementsError}</ActionFeedback>}
            {loading && <ActionFeedback>Loading…</ActionFeedback>}
            {!loading && !statementsError && statements.length === 0 ? (
              <p className="text-ui-body text-ink-secondary py-4">
                No statements yet. NET-terms visits accrue here once payer statements are enabled.
              </p>
            ) : (
              <div className="divide-y divide-zinc-100 border-hairline border-zinc-200 rounded-md">
                {statements.map((s) => (
                  <StatementRow
                    key={s.id}
                    payerId={payer.id}
                    statement={s} recipient={statementRecipient(s, payer)}
                    expanded={openStmtId === s.id}
                    onToggle={() => { if (!pendingRef.current) setOpenStmtId(openStmtId === s.id ? null : s.id); }}
                    pending={pending}
                    onPendingChange={onPendingChange}
                    onChanged={refresh}
                  />
                ))}
              </div>
            )}
          </TabPanel>

          <TabPanel value="ar">
            {arLoading ? <ActionFeedback>Loading…</ActionFeedback>
              : arError ? <ActionFeedback error onRetry={loadAr}>{arError}</ActionFeedback>
              : <ArSummary summary={ar?.summary} />}
          </TabPanel>
        </Tabs>
      </SheetBody>
    </Sheet>
  );
}

function termLabel(v) {
  return { due_on_receipt: "Due on receipt", net15: "Net 15", net30: "Net 30", net60: "Net 60" }[v] || v || "—";
}

function StatementRow({ payerId, statement, recipient, expanded, onToggle, onChanged, pending, onPendingChange }) {
  const detailsId = useId();
  const overdue =
    statement.overdue && OUTSTANDING.has(statement.status) && statement.status !== "paid";
  return (
    <div>
      <Button
        variant="ghost"
        onClick={onToggle}
        disabled={pending}
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        className="w-full h-auto whitespace-normal flex-wrap justify-between px-4 py-3 text-left"
      >
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-zinc-900 text-ui-body">S-{statement.id}</span>
            <Badge tone={STATUS_TONE[statement.status] || "neutral"}>
              {STATUS_LABEL[statement.status] || statement.status}
            </Badge>
            {overdue && (
              <Badge tone="alert">{statement.days_past_due}d past due</Badge>
            )}
          </div>
          <div className="text-ui-caption text-ink-secondary mt-1 u-nums">
            {dateOnly(statement.period_start)} – {dateOnly(statement.period_end)} ·{" "}
            {statement.invoice_count || 0} visit{(statement.invoice_count || 0) === 1 ? "" : "s"}
            {statement.due_date ? ` · due ${dateOnly(statement.due_date)}` : ""}
          </div>
        </div>
        <div className="text-right shrink-0 u-nums">
          <div className="font-medium text-zinc-900 text-ui-body">{money(statement.total)}</div>
          <div className="text-ui-caption text-ink-secondary">{expanded ? "Hide" : "Details"}</div>
        </div>
      </Button>
      {expanded && (
        <div id={detailsId}>
          <StatementDetail payerId={payerId} statement={statement} recipient={recipient} onChanged={onChanged} onPendingChange={onPendingChange} />
        </div>
      )}
    </div>
  );
}

function StatementDetail({ payerId, statement, recipient, onChanged, onPendingChange }) {
  const [lines, setLines] = useState(null);
  const [sequence, setSequence] = useState(null);
  const [sequenceLoaded, setSequenceLoaded] = useState(false);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState(null); // { tone: 'ok'|'err', text }
  const [reconcileOpen, setReconcileOpen] = useState(false);
  const busyRef = useRef(false);
  const [linesError, setLinesError] = useState("");
  const [sequenceError, setSequenceError] = useState("");

  const detailReqRef = useRef(0);
  const base = `/admin/payers/${encodeURIComponent(payerId)}/statements/${encodeURIComponent(statement.id)}`;
  // A confirm answered after the statement changed status is dropped.
  const { ask, dialog } = useAdminDialogs(`${statement.id}:${statement.status}`);
  const named = `S-${statement.id} (${money(statement.total)})`;

  const loadDetail = useCallback(async () => {
    const reqId = ++detailReqRef.current;
    setLinesError("");
    setSequenceError("");
    setSequenceLoaded(false);
    try {
      const r = await adminFetch(base);
      const d = await parseJsonResponse(r, "Could not load statement visits.");
      if (reqId !== detailReqRef.current) return;
      if (!Array.isArray(d?.lines)) throw new Error("Could not load statement visits.");
      setLines(d.lines);
    } catch (err) {
      if (reqId !== detailReqRef.current) return;
      setLinesError(err.message || "Could not load statement visits.");
    }
    try {
      const r2 = await adminFetch(`${base}/followups`);
      const d2 = await parseJsonResponse(r2, "Could not load reminder status.");
      if (reqId !== detailReqRef.current) return;
      setSequence(extractReminderSequence(d2));
      setSequenceLoaded(true);
    } catch (err) {
      if (reqId === detailReqRef.current) {
        setSequence(null);
        setSequenceLoaded(false);
        setSequenceError(err.message || "Could not load reminder status.");
      }
    }
  }, [base]);

  useEffect(() => {
    setLines(null);
    setSequence(null);
    setSequenceLoaded(false);
    loadDetail();
    return () => {
      detailReqRef.current += 1;
    };
  }, [loadDetail]);

  const reloadAfterAction = async () => { await loadDetail(); if (onChanged) await onChanged(); };

  async function act(label, path, body) {
    if (busyRef.current) return false;
    busyRef.current = true;
    onPendingChange(true);
    setBusy(label);
    setNotice(null);
    try {
      const r = await adminFetch(path, { method: "POST", body: body || {} });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        // A refusal can still change state: "Close & send" closes before a blocked send
        // 422s (refresh the sheet, so the row shows `finalized` with the forced "Send
        // to AP" retry), and a failed reminder pauses the chain (reread this statement).
        const reason = plainActionError(d?.error);
        setNotice({ tone: "err", text: d?.statement ? `Statement closed, but not sent. ${reason}` : reason });
        await (d?.statement ? reloadAfterAction() : loadDetail());
        return false;
      }
      // A settled payment can still carry a warning (review asks not recorded);
      // the response is the last place it shows.
      const text = successText(label, d);
      setNotice(d?.warning ? { tone: "err", text: `${text} ${d.warning}` } : { tone: "ok", text });
      await reloadAfterAction();
      return true;
    } catch {
      // The request may have landed. Refresh, so a stale row does not invite a
      // second send.
      setNotice({ tone: "err", text: "No answer from the server. Check the statement before you try again." });
      await reloadAfterAction();
      return false;
    } finally {
      busyRef.current = false;
      onPendingChange(false);
      setBusy("");
    }
  }

  const confirmThen = async (message, confirmLabel, label, path, body) => {
    if (!busyRef.current && await ask(message, { confirmLabel })) await act(label, path, body);
  };

  const status = statement.status;
  const emailAction = EMAIL_ACTIONS[status];
  const canReconcile = ["finalized", "sent", "viewed"].includes(status);

  return (
    <div className="p-4 bg-zinc-50/60">
      {dialog}
      {/* Visit lines */}
      {linesError ? <ActionFeedback error onRetry={loadDetail}>{linesError}</ActionFeedback> : lines === null ? (
        <p className="text-ui-caption text-ink-secondary py-2">Loading visits…</p>
      ) : lines.length === 0 ? (
        <p className="text-ui-caption text-ink-secondary py-2">No visits on this statement.</p>
      ) : (
        <div className="text-ui-caption text-zinc-600 py-1">
          {lines.map((l, i) => (
            <div key={i} className="flex items-center justify-between gap-3 py-1 border-b border-zinc-100 last:border-0">
              <span className="min-w-0 break-words">
                {dateOnly(l.service_date)} · {l.service_type || "Service"}
                {l.service_address ? ` · ${l.service_address}` : ""}
              </span>
              <span className="shrink-0 text-zinc-700 u-nums">{money(l.total)}</span>
            </div>
          ))}
        </div>
      )}

      {/* Actions */}
      <div className="grid grid-cols-2 gap-2 mt-3 [&>*]:w-full [&>:only-child]:col-span-2">
        {emailAction && recipient && (
          <Button size="sm" variant="primary" loading={busy === emailAction.label} disabled={!!busy}
            onClick={() => confirmThen(emailAction.ask(named, recipient), emailAction.button, emailAction.label, `${base}${emailAction.path}`, emailAction.body)}>
            {emailAction.button}
          </Button>
        )}
        {status === "open" && (
          <Button size="sm" variant="primary" loading={busy === "Statement closed"} disabled={!!busy}
            onClick={() => confirmThen(`Close ${named} without sending it? ${LATER_VISITS}`, "Close only", "Statement closed", `${base}/close`, {})}>
            Close only
          </Button>
        )}
        {canReconcile && (
          <Button size="sm" variant="primary" disabled={!!busy} onClick={() => setReconcileOpen((v) => !v)}>
            Record offline payment
          </Button>
        )}
        {status === "paid" && (
          <span className="text-ui-caption text-ink-secondary">Settled {statement.paid_at ? `on ${dateInET(statement.paid_at)}` : ""}.</span>
        )}
      </div>
      {emailAction && !recipient && <p className="text-ui-caption text-alert-fg mt-2">This payer has no AP email. Add one to email this statement.</p>}

      {reconcileOpen && canReconcile && (
        <ReconcileForm
          total={statement.total}
          busy={busy}
          onCancel={() => setReconcileOpen(false)}
          onSubmit={async (method, amount) => {
            const saved = await act("Payment recorded", `${base}/reconcile`, { method, amount });
            if (saved) setReconcileOpen(false);
          }}
        />
      )}

      {sequenceError && <ActionFeedback error onRetry={loadDetail} className="mt-3">{sequenceError}</ActionFeedback>}
      {REMINDER_SEND.has(status) && (
        <DunningControls
          base={base}
          canSend={REMINDER_SEND.get(status)}
          named={named}
          recipient={recipient}
          ask={ask}
          sequence={sequence}
          statusLoading={!sequenceLoaded && !sequenceError}
          statusUnavailable={Boolean(sequenceError)}
          busy={busy}
          act={act}
        />
      )}

      {notice && (
        <ActionFeedback error={notice.tone === "err"} className="mt-3">{notice.text}</ActionFeedback>
      )}
    </div>
  );
}

function ReconcileForm({ total, busy, onCancel, onSubmit }) {
  const [method, setMethod] = useState("check");
  const [amount, setAmount] = useState(total != null ? Number(total).toFixed(2) : "");
  // Validate the complete input rather than accepting parseFloat's valid prefix.
  // Commas are allowed only in conventional US groups, and cents are limited to
  // two digits. The server still re-checks the amount against the locked total.
  const parsed = parseCurrencyInput(amount);
  const valid = parsed !== null;
  return (
    <fieldset disabled={!!busy} className="min-w-0 m-0 mt-3 p-4 border-hairline border-zinc-200 rounded-md bg-white grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-end">
      <Field label="Method" className="col-span-2 w-full sm:w-auto">
        <Select value={method} onChange={(e) => setMethod(e.target.value)}>
          <option value="check">Check</option>
          <option value="ach">ACH / bank transfer</option>
          <option value="wire">Wire</option>
          <option value="offline">Other (offline)</option>
        </Select>
      </Field>
      <Field label="Amount" error={!valid ? "Enter a positive amount to record payment." : undefined} className="col-span-2 w-full sm:w-40">
        <Input
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          inputMode="decimal"
          className="u-nums"
          aria-invalid={!valid}
        />
      </Field>
      <Button size="sm" loading={busy === "Payment recorded"} disabled={!!busy || !valid} onClick={() => valid && onSubmit(method, parsed)}>
        Record
      </Button>
      <Button size="sm" variant="ghost" disabled={!!busy} onClick={onCancel}>
        Cancel
      </Button>
    </fieldset>
  );
}

function reminderStatusText(sequence, statusLoading, statusUnavailable) {
  if (statusLoading) return "loading…";
  if (statusUnavailable) return "status unavailable";
  const st = sequence?.status;
  if (st === "active") return `active${sequence.next_step_label ? ` · next: ${sequence.next_step_label}` : ""}`;
  if (st === "paused") return sequence.paused_reason ? `paused · ${plainActionError(sequence.paused_reason)}` : "paused";
  if (st === "stopped") return sequence.stopped_reason ? `stopped · ${sequence.stopped_reason}` : "stopped";
  return st === "completed" ? "complete" : "not started";
}

function DunningControls({ base, canSend, named, recipient, ask, sequence, statusLoading = false, statusUnavailable = false, busy, act }) {
  const statusPending = statusLoading || statusUnavailable;
  const st = statusPending ? null : (sequence?.status || null);
  const actionsDisabled = !!busy || statusLoading;
  const ended = st === "stopped" || st === "completed";
  async function sendNow() {
    // The chain can be paused after this sheet loaded; a send turns it back on.
    const resumes = st === "paused" ? " This turns reminders back on." : " If reminders are paused, this turns them back on.";
    if (await ask(`Email the next reminder for ${named} to ${recipient} now?${resumes}`, { confirmLabel: "Send reminder" })) {
      await act("Reminder sent", `${base}/followups/send-now`, {});
    }
  }
  async function stop() {
    const reason = await ask(`Stop reminders for ${named}? You cannot turn them back on here.`, { input: "Reason (optional)", optional: true, confirmLabel: "Stop reminders" });
    if (reason !== null) await act("Reminders stopped", `${base}/followups/stop`, reason ? { reason } : {});
  }
  return (
    <div className="mt-2 pt-2 border-t border-zinc-100">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ui-caption text-ink-secondary">
          Reminders: {reminderStatusText(sequence, statusLoading, statusUnavailable)}
        </span>
      </div>
      <div className="u-scroll-strip flex min-w-0 gap-2 [&>*]:shrink-0">
        {canSend && recipient && !ended && (
          <Button size="sm" variant="primary" loading={busy === "Reminder sent"} disabled={actionsDisabled} onClick={sendNow}>
            Send reminder now
          </Button>
        )}
        {st === "paused" ? (
          <Button size="sm" variant="primary" loading={busy === "Reminders resumed"} disabled={actionsDisabled} onClick={() => act("Reminders resumed", `${base}/followups/resume`, {})}>
            Resume
          </Button>
        ) : !ended ? (
          <Button size="sm" variant="primary" loading={busy === "Reminders paused"} disabled={actionsDisabled} onClick={() => act("Reminders paused", `${base}/followups/pause`, {})}>
            Pause
          </Button>
        ) : null}
        {!ended && (
          <Button size="sm" variant="ghost" loading={busy === "Reminders stopped"} disabled={actionsDisabled} onClick={stop}>
            Stop
          </Button>
        )}
      </div>
    </div>
  );
}

function ArSummary({ summary }) {
  if (!summary) return <ActionFeedback error>Payer aging is unavailable.</ActionFeedback>;
  if (summary.statement_count === 0) {
    return <p className="text-ui-body text-ink-secondary py-2">No outstanding balance.</p>;
  }
  const buckets = summary.buckets || {};
  const rows = [
    ["Current", buckets.current],
    ["1–15 days", buckets.b1_15],
    ["16–30 days", buckets.b16_30],
    ["31–45 days", buckets.b31_45],
    ["45+ days", buckets.b45_plus],
  ];
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-4">
        <Stat label="Outstanding" value={money(summary.outstanding_total)} />
        <Stat label="Past due" value={money(summary.past_due_total)} alert={summary.past_due_total > 0} />
        <Stat label="Statements" value={summary.statement_count} />
        {summary.oldest_days_past_due != null && summary.oldest_days_past_due > 0 && (
          <Stat label="Oldest past due" value={`${summary.oldest_days_past_due}d`} alert />
        )}
      </div>
      <div className="border-hairline border-zinc-200 rounded-md overflow-hidden">
        {rows.map(([label, b], i) => (
          <div
            key={label}
            className={`flex items-center justify-between gap-3 px-3 py-2 text-ui-caption u-nums ${i % 2 ? "bg-zinc-50/60" : ""}`}
          >
            <span className="text-zinc-600">{label}</span>
            <span className={`${i >= 2 && b?.total > 0 ? "text-alert-fg" : "text-zinc-700"}`}>
              {money(b?.total)} {b?.count ? `(${b.count})` : ""}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function Stat({ label, value, alert }) {
  return (
    <div>
      <div className="text-ui-caption text-ink-secondary font-medium">{label}</div>
      <div className={`text-18 leading-[1.35] font-medium u-nums ${alert ? "text-alert-fg" : "text-zinc-900"}`}>{value}</div>
    </div>
  );
}
