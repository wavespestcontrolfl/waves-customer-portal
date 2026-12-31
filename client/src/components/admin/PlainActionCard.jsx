// admin-ui-standard: v1
/**
 * The plain words on a bar card (owner 2026-12-23, "ok build steps"): what will happen, who hears about it, and what the
 * tap does. The words come from the server (services/intelligence-bar/plain-card.js), next to the contract and never in
 * place of it: the full contract stays under "Show details" unless the words already say all of it (`plain.who`), and
 * Confirm still echoes the contract's hash.
 */
import { Button } from "../ui/Button";

const TITLE = "text-18 font-semibold leading-tight break-words";
const BODY = "text-[14px] text-zinc-800 break-words";

// A short fact sits beside its label; a long one goes under it, so nothing runs off a phone.
const LONG = 26;

function Rows({ rows, wide }) {
  if (!rows?.length) return null;
  return (
    <dl className="m-0 flex flex-col gap-1">
      {rows.map((row, i) => {
        const under = wide && String(row.value).length > LONG;
        const shape = under ? "" : wide ? "flex justify-between gap-3" : "flex gap-3";
        return (
          <div key={i} className={shape}>
            <dt className={`text-[14px] text-zinc-600 ${wide ? "min-w-0 break-words" : "w-12 shrink-0"}`}>{row.label}</dt>
            <dd className={`m-0 text-zinc-900 min-w-0 break-words ${under ? "text-[14px]" : "text-[16px] font-semibold"} ${wide && !under ? "text-right" : ""}`}>{row.value}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** The question the card asks. Warnings are never folded: they sit right above the buttons. */
export function PlainQuestion({ plain, why, titleId, position }) {
  const slots = [plain.from && { label: "From", value: plain.from }, plain.to && { label: "To", value: plain.to }].filter(Boolean);
  return (
    <div className="flex flex-col gap-2.5 mb-3">
      <div>
        {position && <div className="text-[14px] text-zinc-600">{position}</div>}
        <div id={titleId} className={`${TITLE} text-zinc-900`}>{plain.title}</div>
        {plain.place && <div className="text-[14px] text-zinc-600">{plain.place}</div>}
        {why && <div className={`${BODY} mt-1.5 [overflow-wrap:anywhere]`}>{why}</div>}
      </div>
      {plain.quote && <div className={`${BODY} whitespace-pre-wrap rounded-sm bg-zinc-50 px-3 py-2`}>{plain.quote}</div>}
      <Rows rows={slots} />
      <Rows rows={plain.rows} wide />
      {(plain.lines || []).map((line, i) => <div key={i} className={BODY}>{line}</div>)}
      {plain.warnings?.length > 0 && (
        <div role="note" className="text-[14px] font-medium text-alert-fg break-words flex flex-col gap-1">
          {plain.warnings.map((line, i) => <div key={i}>{line}</div>)}
        </div>
      )}
    </div>
  );
}

// The clock is news only when time is short; an ended card says so itself.
const CLOCK_FROM_MS = 120000;

/** How long the card can still be used, once that is under two minutes. */
export function Countdown({ remaining }) {
  if (remaining === null || remaining > CLOCK_FROM_MS) return null;
  const s = Math.max(0, Math.floor(remaining / 1000));
  return <div className="text-[14px] text-zinc-600 mt-2">Expires in {`${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`}</div>;
}

/** The saved record a finished action points at. */
export function SavedRecord({ receipt }) {
  return (
    <>
      {receipt?.summary && <div className={BODY}>{receipt.summary}</div>}
      {/^\/admin\//.test(receipt?.href) && <a href={receipt.href} className="inline-flex items-center min-h-11 text-[14px] underline text-zinc-900">Open saved record</a>}
    </>
  );
}

// What happened, then why, then what to do. A missing reason is said to be missing, never filled in.
const NO_REASON = "The bar was not told why.";
export const NO_ANSWER = "The action could not be completed";
export const NO_OUTCOME = "The outcome is not established. Check status before taking further action.";
export const ASK_AGAIN = "Ask again to get a new card.";
const saysNextStep = (text) => /\b(ask|try|check|open|use|call|pick|choose)\b/i.test(text || "");

function resultWords(plain, status, said) {
  const detail = [NO_ANSWER, NO_OUTCOME].includes(said) ? null : said; // the card's own filler is not a reason
  if (status === "confirmed") return { title: `Done. ${plain.done}`, lines: [detail] };
  if (status === "failed") return { title: plain.not_done, lines: [detail || NO_REASON, saysNextStep(detail) ? null : ASK_AGAIN], alert: true };
  if (status === "partial") return { title: "Partly done.", lines: [detail || NO_REASON, saysNextStep(detail) ? null : "Check the record before you try again."], alert: true };
  if (status === "accepted") return { title: "Sent.", lines: ["We don't know yet if it was delivered.", detail] };
  if (status === "unknown") return { title: "I don't know if that saved.", lines: [detail || "The answer never came back.", "Check before you try again, so it doesn't happen twice."], alert: true };
  if (status === "cancelled") return { title: "Canceled. Nothing changed.", lines: [detail] };
  return null;
}

/** What the operator sees after the tap, or null for a state that keeps its own words (a picked product, a card shown again). */
function PlainResult({ plain, status, detail, receipt, onCheck }) {
  const words = resultWords(plain, status, detail);
  if (!words) return null;
  return (
    <div role="status" className="flex flex-col gap-1.5">
      <div className={`${TITLE} ${words.alert ? "text-alert-fg" : "text-zinc-900"}`}>{words.title}</div>
      {plain.who && <div className="text-[14px] text-zinc-600 break-words">{plain.who}</div>}
      {words.lines.filter(Boolean).map((line, i) => <div key={i} className={BODY}>{line}</div>)}
      <SavedRecord receipt={receipt} />
      {status === "unknown" && <div><Button variant="primary" density="comfortable" type="button" onClick={onCheck}>Check now</Button></div>}
    </div>
  );
}

/** Does this card, in this state, use the plain words? A picker, a look-only card and a card with no plain words keep the older layout. */
export function showsPlain(contract, status) {
  if (!contract?.plain || Array.isArray(contract.product_choices) || contract.preview_only === true) return false;
  return !status || ["confirming", "cancelling"].includes(status) || Boolean(resultWords(contract.plain, status));
}

// The server's sentence for a card whose rows do not say everything (services/intelligence-bar/plain-card.js).
const MORE = "There is more under Show details.";
const DETAILS = "mt-1 -mb-2 text-[14px]";

/** The full contract behind a fold. A card with no fold (`noFold`) shows it open when the server says the words above leave something out (`more`). */
function Details({ plain, asking, noFold, overflow, children }) {
  if (plain.who) return null;
  // Cards made before the server said `more` carry its older signs.
  const more = plain.more || overflow?.length > 0 || plain.lines?.includes(MORE);
  if (noFold) return asking && more ? <div className={`${DETAILS} pt-3`}>{children}</div> : null;
  return (
    <details className={DETAILS}>
      <summary className="cursor-pointer py-3 leading-5 text-zinc-600">Show details</summary>
      {children}
    </details>
  );
}

/** One card: the question with its two buttons, or what happened. `details` is the full contract. */
export function PlainCard({ plain, status, detail, receipt, remaining, number, total, titleId, details, overflow, why, noFold, cancelLabel, onConfirm, onCancel, onEdit, onCheck }) {
  const busy = status === "confirming" || status === "cancelling";
  const asking = busy || !status;
  // "Cancel visit" beside "Cancel" would be a trap.
  const goBack = cancelLabel || (plain.button.startsWith("Cancel") ? "Go back" : "Cancel");
  return (
    // No box of its own: the bar it sits in is the box. A line parts it from the card above.
    <div className={number > 1 ? "border-t border-zinc-300 pt-3" : ""}>
      {asking ? (
        <>
          <PlainQuestion plain={noFold ? { ...plain, lines: plain.lines?.filter((line) => line !== MORE) } : plain} why={why} titleId={titleId} position={total > 1 ? `Card ${number} of ${total}` : null} />
          {detail && <div className="text-[14px] text-alert-fg mb-2">{detail}</div>}
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" density="comfortable" type="button" disabled={busy} aria-describedby={titleId} onClick={onConfirm}>
              {status === "confirming" ? "Working…" : plain.button}
            </Button>
            <Button variant="ghost" density="comfortable" type="button" disabled={busy} aria-describedby={titleId} onClick={onCancel}>
              {status === "cancelling" ? "Canceling…" : goBack}
            </Button>
            {onEdit && <Button variant="ghost" density="comfortable" type="button" disabled={busy} aria-describedby={titleId} onClick={onEdit}>Edit</Button>}
          </div>
          <Countdown remaining={remaining} />
        </>
      ) : <PlainResult plain={plain} status={status} detail={detail} receipt={receipt} onCheck={onCheck} />}
      <Details plain={plain} asking={asking} noFold={noFold} overflow={overflow}>{details}</Details>
    </div>
  );
}
