// admin-ui-standard: v1
// Rate review → Send letters (annual rate review comms lane, plan
// annual-rate-review-2026-09-30 step 4). Mounted in the Pricing hub → Rate
// review screen under the batch table, after the owner approves the batch.
//
// Approval and sending happen HERE, in the authenticated admin screen —
// never by replying to an email (CLAUDE.md rule 14). The panel reads the
// send preview (who gets a letter, on which channels, every suppression and
// its reason), and Send posts the preview's digest: if the list or the cost
// block changed in between, the server refuses and the panel reloads.
// Dark behind GATE_RATE_REVIEW — every route answers 404 while it is off.
import { useCallback, useEffect, useRef, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";
import {
  ActionFeedback, Badge, Button, Card, CardBody, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle,
  Table, TBody, TD, TH, THead, TR,
} from "../ui";

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function fmtDay(day) {
  if (!day) return "";
  const d = new Date(`${day}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function channelText(c) {
  if (c.reason) return "—";
  return [c.channels?.email && "Email", c.channels?.sms && "Text"].filter(Boolean).join(" + ") || "—";
}

function SendRow({ customer }) {
  const lines = customer.lines || [];
  const suppressed = customer.suppressedLines || [];
  return (
    <TR>
      <TD className="font-medium">{customer.name}</TD>
      <TD data-label="Letter"><div>
        {lines.map((l) => (
          <div key={l.noticeId} className="text-ui-body">{l.service}: {l.now} → {l.new} · from {fmtDay(l.effectiveDate)}</div>
        ))}
        {suppressed.map((l) => (
          <div key={l.noticeId} className="text-ui-caption text-ink-secondary">Held: {l.service} · {l.label}</div>
        ))}
        {customer.alreadySent > 0 && <div className="text-ui-caption text-ink-tertiary">{plural(customer.alreadySent, "line")} already sent</div>}
        {customer.lastAttemptUnreachable && <div className="text-ui-caption text-ink-secondary">Last send reached no channel: fix the contact or notification preferences first</div>}
      </div></TD>
      <TD data-label="Channels">{channelText(customer)}</TD>
      <TD data-label="Status" align="right" className="max-[1100px]:text-left"><div>
        {customer.reason
          ? <Badge tone="warn">{customer.reasonLabel}</Badge>
          : lines.length ? <Badge tone="neutral">Will send</Badge> : <Badge tone="neutral">Nothing to send</Badge>}
      </div></TD>
    </TR>
  );
}

const COUNT_LABELS = [["letters", "letters"], ["email", "by email"], ["sms", "by text"], ["suppressedLines", "held back"], ["awaitingLines", "waiting for another line"], ["heldLines", "held by another line"], ["alreadySent", "already sent"]];

// One place for the preview's defaults, so the render never re-guards them.
function normalizePreview(preview) {
  const counts = Object.fromEntries(COUNT_LABELS.map(([key]) => [key, Number(preview?.counts?.[key]) || 0]));
  return { counts, customers: preview?.customers || [], costBlockReady: !!preview?.costBlockReady, unscheduled: Number(preview?.unscheduled) || 0 };
}

function PanelBody({ state, error, view, onRetry }) {
  if (state === "loading") return <div className="text-ui-body text-ink-secondary">Loading the send list…</div>;
  if (state === "error") return <ActionFeedback error onRetry={onRetry}>{error}</ActionFeedback>;
  return (
    <>
      {!view.costBlockReady && (
        <ActionFeedback error>Write the cost block in Settings first. The letter prints it, and nothing sends without it.</ActionFeedback>
      )}
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-ui-body text-ink-secondary">
        {COUNT_LABELS.filter(([key]) => view.counts[key] > 0).map(([key, label]) => (
          <span key={key}><span className="u-nums text-zinc-900">{view.counts[key]}</span> {label}</span>
        ))}
      </div>
      {view.customers.length ? (
        <Table layout="records" aria-label="Letters to send">
          <THead>
            <TR><TH>Customer</TH><TH>Letter</TH><TH>Channels</TH><TH align="right">Status</TH></TR>
          </THead>
          <TBody>
            {view.customers.map((c) => <SendRow key={c.customerId} customer={c} />)}
          </TBody>
        </Table>
      ) : (
        <div className="text-ui-body text-ink-secondary">No notices are prepared for this batch yet.</div>
      )}
    </>
  );
}

// disabled: the page has another write in flight (one save at a time).
// onBusyChange(true|false): this panel's own request is in flight, so the page
// disables its row controls. onChanged(): a prepare or send finished, so the
// page re-reads the batch (rows move approved → sent). refreshKey: changes
// when the page saved something the preview depends on (an approval, the
// cost block), so the preview is read again.
export default function RateReviewSendPanel({ batchKey, disabled = false, refreshKey = 0, onBusyChange, onChanged }) {
  const [{ state, error, preview }, setRead] = useState({ state: "loading" }); // loading | ready | off | error
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);

  // Only the newest read may land: an approval, a prepare and a cost block save
  // can each start one, and an older answer would show a list that is gone.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    if (!batchKey) return;
    const seq = ++loadSeq.current;
    const show = (next) => { if (loadSeq.current === seq) setRead((now) => ({ ...now, ...next })); };
    show({ state: "loading" });
    try {
      show({ state: "ready", preview: await adminFetch(`/admin/rate-review/batches/${batchKey}/send-preview`) });
    } catch (e) {
      show(e.status === 404 ? { state: "off" } : { state: "error", error: e.message || "Could not load the send preview." });
    }
  }, [batchKey, refreshKey]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (onBusyChange) onBusyChange(busy);
    return () => { if (onBusyChange && busy) onBusyChange(false); };
  }, [busy, onBusyChange]);

  const scheduleDrafts = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const data = await adminFetch(`/admin/rate-review/batches/${batchKey}/schedule`, { method: "POST", body: JSON.stringify({}) });
      setFeedback({ ok: true, text: `${plural(data.created || 0, "notice")} ready to send${data.held?.length ? `; ${plural(data.held.length, "line")} held, the table above says why` : ""}.` });
    } catch (e) {
      setFeedback({ ok: false, text: e.message || "Could not create the notices." });
    } finally {
      setBusy(false);
      load();
      if (onChanged) onChanged();
    }
  };

  const send = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const data = await adminFetch(`/admin/rate-review/batches/${batchKey}/send`, { method: "POST", body: JSON.stringify({ expectedDigest: preview?.digest || "" }) });
      // Success only when the server says so AND nothing is incomplete: every counter that
      // means "not everything went out" is named, and a nonzero one is never a success.
      const extra = [
        data.stoppedByGate && `${data.stoppedByGate} stopped because the rate review was switched off mid-send`,
        data.inFlight && `${data.inFlight} not sent: held or changed since the preview, send again`,
        data.unreachable && `${data.unreachable} unreachable`,
        data.uncertain && `${data.uncertain} held: outcome uncertain, check the email log`,
        data.failed && `${data.failed} failed`,
      ].filter(Boolean).join(", ");
      const incomplete = !!(data.stoppedByGate || data.inFlight || data.unreachable || data.uncertain || data.failed);
      setFeedback({ ok: data.ok === true && !incomplete, text: `${plural(data.sent || 0, "letter")} sent (${data.emailed || 0} emailed, ${data.texted || 0} texted)${extra ? `; ${extra}` : ""}.` });
    } catch (e) {
      setFeedback({ ok: false, text: e.message || "Could not send the letters." });
    } finally {
      setBusy(false);
      setConfirming(false);
      load();
      if (onChanged) onChanged();
    }
  };

  if (state === "off") return null;

  const view = normalizePreview(preview);
  const canSend = state === "ready" && view.costBlockReady && view.counts.letters > 0;
  const lettersLabel = plural(view.counts.letters, "letter");

  return (
    <Card>
      <CardBody className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-18 font-medium text-zinc-900">Send letters</div>
          <div className="grid w-full auto-cols-fr grid-flow-col gap-2 sm:w-auto">
            {view.unscheduled > 0 && (
              <Button className="w-full" onClick={scheduleDrafts} disabled={busy || disabled}>Prepare {plural(view.unscheduled, "notice")}</Button>
            )}
            <Button className="w-full" onClick={() => setConfirming(true)} disabled={!canSend || busy || disabled}>Send {lettersLabel}</Button>
          </div>
        </div>
        {feedback && <ActionFeedback error={!feedback.ok}>{feedback.text}</ActionFeedback>}
        <PanelBody state={state} error={error} view={view} onRetry={load} />
      </CardBody>

      <Dialog open={confirming} onClose={() => !busy && setConfirming(false)} size="md">
        <DialogHeader><DialogTitle>Send {lettersLabel}</DialogTitle></DialogHeader>
        <DialogBody className="space-y-3">
          <p className="m-0">
            {view.counts.email} by email and {view.counts.sms} by text go out now. Each letter names the date its new rate
            starts: the first application, the first monthly charge or the prepaid renewal on or after that date. Every date
            is at least 30 days from today (32 for a prepaid renewal). The notice counts from the day each letter goes out;
            a letter sent with less notice holds its rate change.
          </p>
          <p className="m-0 text-ink-secondary">
            Held back and not sent: {plural(view.counts.suppressedLines, "line")}. If the list or the cost block changed
            since this preview, nothing sends and the list reloads.
          </p>
        </DialogBody>
        <DialogFooter className="grid grid-cols-2 gap-2">
          <Button variant="ghost" className="w-full" onClick={() => setConfirming(false)} disabled={busy}>Cancel</Button>
          <Button className="w-full" onClick={send} loading={busy} disabled={disabled}>Send {lettersLabel}</Button>
        </DialogFooter>
      </Dialog>
    </Card>
  );
}
