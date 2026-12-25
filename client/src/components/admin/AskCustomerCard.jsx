/**
 * The customer named in a question, on screen about a second after it is asked, while the answer is still being written
 * (owner 2026-12-24). client/src/components/admin/AskCustomerCard.jsx
 *
 * It comes straight from the records (server: intelligence-bar/customer-card.js), so it never waits for the AI and never
 * holds the answer up: a read that fails shows nothing. Call asks before it rings; Text and Open only open the screen.
 */
import { useCallback, useRef, useState } from "react";
import { Link } from "react-router-dom";
import CallBridgeLink from "./CallBridgeLink";
import { fmtMoney } from "../../lib/money";
import { formatETDateOnly } from "../../lib/timezone";
import "./askCustomerCard.css";

const STATUS_WORDS = { en_route: "on the way", on_site: "on site", completed: "done" };
const day = (value) => formatETDateOnly(value, { month: "short", day: "numeric", ...(value.slice(0, 4) === String(new Date().getFullYear()) ? {} : { year: "numeric" }) });
const listed = (...parts) => parts.filter(Boolean).join(", ");

function clock(time) {
  if (!time) return null;
  const [hour, minute] = time.split(":").map(Number);
  return `${hour % 12 || 12}${minute ? `:${String(minute).padStart(2, "0")}` : ""} ${hour < 12 ? "AM" : "PM"}`;
}

/** An open bill only says what was sent and when: whether it is owed, or a payment is on its way, is for the answer, which checks. */
function billLine({ total, status, paid_on: paidOn, sent_on: sentOn }) {
  if (status === "prepaid") return listed(fmtMoney(total), "prepaid"); // covered by credit, not a payment that day
  if (status === "paid") return listed(fmtMoney(total), paidOn ? `paid ${day(paidOn)}` : "paid");
  if (status === "refunded") return listed(fmtMoney(total), "refunded");
  return listed(fmtMoney(total), sentOn && `sent ${day(sentOn)}`);
}

/**
 * What is on screen while a question runs: the named customer's card and the answer's words so far. Only the newest
 * question's are ever shown.
 */
export function useAskLive(request) {
  const [shown, setShown] = useState(null);
  const [words, setWords] = useState("");
  const newest = useRef(0);
  const read = useRef(null); // what the card on screen was read by
  const clear = useCallback(() => { newest.current += 1; read.current = null; setShown(null); setWords(""); }, []);
  const load = useCallback((body) => {
    clear();
    const mine = newest.current;
    read.current = body;
    request("/admin/intelligence-bar/customer-card", { method: "POST", body: JSON.stringify(body) })
      .then((found) => {
        if (newest.current !== mine) return;
        if (found?.card) read.current = { customer_id: found.card.customer_id };
        setShown(found?.card || found?.choices?.length ? found : null);
      }, () => { if (newest.current === mine) setShown(null); });
    return (text) => { if (newest.current === mine) setWords(text); };
  }, [clear, request]);
  /** A new question. Returns where its words go as they come. */
  const ask = useCallback((prompt, target) => load({ prompt, customer_id: target?.customer_id }), [load]);
  /** A saved request is opened or refreshed: a picked customer gets a card, and the same request keeps the one it has. */
  const follow = useCallback((candidate, sameRequest) => {
    setWords("");
    if (candidate) load({ customer_id: candidate.customer_id });
    else if (!sameRequest) clear();
  }, [clear, load]);
  /** Something was changed: the old card goes at once, so nobody calls an old number, and the same customer is read again. */
  const refresh = useCallback(() => { if (read.current) load(read.current); }, [load]);
  /** "Which customer?" answered. */
  const pick = useCallback((customerId) => load({ customer_id: customerId }), [load]);
  /** A reply with receipts says something was changed. */
  const changed = useCallback((receipts) => { if (receipts?.length) refresh(); }, [refresh]);
  return { shown, words, ask, follow, refresh, changed, pick, clear };
}

const BUTTON = "ask-card__button u-focus-ring";

function CallButton({ card, canCall }) {
  return canCall
    ? <CallBridgeLink phone={card.phone} customerName={card.name} customerIdHint={card.customer_id} ownCell styledButton className={BUTTON}>Call</CallBridgeLink>
    : <a className={BUTTON} href={`tel:${card.phone}`} aria-label={`Call ${card.name}`}>Call</a>;
}

function Facts({ card }) {
  const rows = [
    // Left out by the server when a technician has no visit of their own there today.
    ...(card.today && !card.today.length ? [null] : card.today || []).map((visit) => ["Today", visit ? listed(visit.service, clock(visit.time), STATUS_WORDS[visit.status]) : "No visit"]),
    ["Last visit", card.last_visit ? listed(day(card.last_visit.date), card.last_visit.service) : "None yet"],
    // Left out by the server when it could not tell who pays.
    ...(card.last_bill === undefined ? [] : [["Last bill", card.last_bill ? billLine(card.last_bill) : "None yet"]]),
  ];
  return <dl>{rows.map(([label, value], i) => <div key={`${label}${i}`}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

/**
 * "Which customer?" waits for the answer and only opens that person's card: it changes no answer and asks nothing again.
 * (Names are offered when no record has the name as said, or a technician has two customers by it.)
 */
function WhichCustomer({ choices, onPick }) {
  return (
    <div className="ask-card" role="group" aria-label="Which customer?">
      <strong>Which customer?</strong>
      {choices.map((person) => (
        <button key={person.customer_id} type="button" className="ask-card__pick u-focus-ring" onClick={() => onPick(person.customer_id)}>
          <span>{person.name}</span>{person.address && <small>{person.address}</small>}
        </button>
      ))}
    </div>
  );
}

/** The finished request is about somebody else, or itself asks which customer is meant. */
const notTheirs = (task, card) => (task?.taskState === "needs_information" && task.candidates?.length > 0)
  || Boolean(card && task?.taskTarget?.customer_id && task.taskTarget.customer_id !== card.customer_id);
/**
 * `asked` (answer buttons, cards) and the open request's own (`task`) are on screen already: "Which customer?" is never
 * asked beside one.
 */
export default function AskCustomerCard({ shown, hidden, running, task, asked = [], onPick, onNavigate, canCall }) {
  const { card, choices } = shown || {};
  if (!shown || hidden || (!running && notTheirs(task, card))) return null;
  const busy = running || [task?.receipts, task?.pendingActions, ...asked].some((list) => list?.length);
  if (!card) return busy ? null : <WhichCustomer choices={choices} onPick={onPick} />;
  const id = encodeURIComponent(card.customer_id);
  const phone = card.phone && encodeURIComponent(card.phone);
  return (
    <section className="ask-card" aria-label={card.name}>
      <strong>{card.name}</strong>
      <Facts card={card} />
      <div className="ask-card__actions">
        {phone && <CallButton card={card} canCall={canCall} />}
        {phone && <Link className={BUTTON} to={`/admin/communications?phone=${phone}&customerId=${id}&action=sms#tab=sms`} onClick={onNavigate} aria-label={`Text ${card.name}`}>Text</Link>}
        <Link className={BUTTON} to={`/admin/customers?customerId=${id}`} onClick={onNavigate} aria-label={`Open ${card.name}`}>Open</Link>
      </div>
    </section>
  );
}
