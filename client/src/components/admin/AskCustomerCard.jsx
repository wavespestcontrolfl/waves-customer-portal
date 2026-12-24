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

/** An open bill only says what was sent and when: whether it is owed is for the answer, which checks payments. */
function billLine({ total, status, paid_on: paidOn, sent_on: sentOn }) {
  if (status === "prepaid") return listed(fmtMoney(total), "prepaid"); // covered by credit, not a payment that day
  if (status === "paid") return listed(fmtMoney(total), paidOn ? `paid ${day(paidOn)}` : "paid");
  if (status === "refunded") return listed(fmtMoney(total), "refunded");
  if (status === "processing") return listed(fmtMoney(total), "payment processing");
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
  const load = useCallback((body, keep) => {
    if (keep) newest.current += 1; else clear();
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
  /** Something was changed: read the same customer again, so an old number or balance does not stay beside the receipt. */
  const refresh = useCallback(() => { if (read.current) load(read.current, true); }, [load]);
  /** "Which customer?" answered. */
  const pick = useCallback((customerId) => load({ customer_id: customerId }), [load]);
  return { shown, words, ask, follow, refresh, pick, clear };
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
 * (Names are offered when no record has the name as said, or a technician has two customers by it.) `asked`: the names,
 * answer buttons, cards or receipts already on screen; it is never asked beside one.
 */
export default function AskCustomerCard({ shown, running, asked = [], onPick, onNavigate, canCall }) {
  if (!shown) return null;
  const { card, choices } = shown;
  if (!card) {
    return running || asked.some((list) => list?.length) ? null : (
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
  const id = encodeURIComponent(card.customer_id);
  const phone = card.phone && encodeURIComponent(card.phone);
  const button = "ask-card__button u-focus-ring";
  return (
    <section className="ask-card" aria-label={card.name}>
      <strong>{card.name}</strong>
      <Facts card={card} />
      <div className="ask-card__actions">
        {phone && (canCall
          ? <CallBridgeLink phone={card.phone} customerName={card.name} customerIdHint={card.customer_id} ownCell styledButton className={button}>Call</CallBridgeLink>
          : <a className={button} href={`tel:${card.phone}`} aria-label={`Call ${card.name}`}>Call</a>)}
        {phone && <Link className={button} to={`/admin/communications?phone=${phone}&customerId=${id}&action=sms#tab=sms`} onClick={onNavigate} aria-label={`Text ${card.name}`}>Text</Link>}
        <Link className={button} to={`/admin/customers?customerId=${id}`} onClick={onNavigate} aria-label={`Open ${card.name}`}>Open</Link>
      </div>
    </section>
  );
}
