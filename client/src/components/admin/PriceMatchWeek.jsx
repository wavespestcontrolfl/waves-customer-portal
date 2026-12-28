import { useCallback, useEffect, useRef, useState } from "react";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { adminFetch } from "../../utils/admin-fetch";
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader } from "../ui";
import PriceMatchSearch from "./PriceMatchSearch";
import { safeExternalHref } from "../../pages/admin/inventoryCompactHelpers";

const money = (value) => `$${Number(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dollars = (value) => `$${Math.round(Number(value)).toLocaleString("en-US")}`;
// "2026-12-02" -> "Dec 2". Noon keeps the day the same in every time zone.
const day = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });

// "Taurus SC 78 fl oz. Bottle" -> "78 fl oz". The size as the invoice prints it, when it prints one.
const sizeOf = (title) => /\b\d[\d./]*\s*(?:fl\.?\s*oz|oz|lbs?|gal(?:lon)?s?|quarts?|pints?|qt|pt)\b/i.exec(title || "")?.[0].toLowerCase();
const nameWithSize = ({ name, title }) => (sizeOf(title) && name !== title ? `${name}, ${sizeOf(title)}` : name);

const Quiet = ({ children }) => <p className="text-ui-body text-ink-secondary u-nums">{children}</p>;

function Section({ title, empty, children }) {
  return (
    <Card className="mb-4 min-w-0 overflow-hidden">
      <CardHeader><h2 className="text-ui-body font-medium">{title}</h2></CardHeader>
      {empty && <CardBody><Quiet>{empty}</Quiet></CardBody>}
      {children}
    </Card>
  );
}

function Line({ name, tag, children, actions, failure }) {
  return (
    <div className="border-b border-hairline border-zinc-200 p-4 last:border-b-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="min-w-0 break-words text-ui-body font-medium">{name}</h3>
        {tag}
      </div>
      {children}
      {actions && <div className="mt-3 flex flex-wrap gap-2">{actions}</div>}
      {failure && <p role="alert" className="mt-2 text-ui-body text-alert-fg">{failure}</p>}
    </div>
  );
}

// A save that failed is said on the row that was tapped, never off screen at the top of the page.
const failureAt = ({ failed }, at) => (failed?.at === at ? failed.message : null);

function betterPrice(best) {
  const what = best.generic ? `Approved generic: ${best.generic}, ` : "";
  const shipping = best.shipping?.basis === "estimated" ? ", shipping is an estimate" : "";
  return `${what}${money(best.price)} at ${best.vendor}${shipping}`;
}

// What the owner can do with a finding. A generic that is not ready to record is only ever "ask Mark".
function findingActions(finding, { decide, busy }, at) {
  const { best, overpaidPerUnit } = finding;
  const cheaper = Boolean(best) && overpaidPerUnit > 0;
  const base = {
    key: finding.key, name: nameWithSize(finding), itemNumber: finding.itemNumber, size: finding.size,
    seenPrice: Math.max(finding.latest.price, finding.priceNow ?? 0), // the higher price on the screen: a skipped item is back only above it
    wantedPrice: cheaper ? best.price : finding.lowest?.price, wantedFrom: cheaper ? best.vendor : null,
  };
  const choices = [["open", "Add to my list for Mark"], ["bought", "I bought the cheaper one"], ["skipped", "Skip"]];
  return choices.filter(([status]) => status !== "bought" || (cheaper && best.action === "buy")).map(([status, label]) => (
    <Button key={status} variant={status === "open" ? "primary" : "ghost"} disabled={busy} onClick={() => decide({ ...base, status }, at)}>{label}</Button>
  ));
}

// The price to ask Mark for: the cheaper one, unless it can simply be bought; else the lowest we paid.
function askFor({ best, lowest, overpaidPerUnit }) {
  if (best && overpaidPerUnit > 0) return best.action === "buy" ? null : best.price;
  return lowest?.price ?? null;
}

function Finding({ finding, act }) {
  const { best, latest, lowest, overpaidPerUnit, risePerUnit, yearlySaving } = finding;
  const ask = askFor(finding);
  const at = `week ${finding.key} ${finding.size}`;
  return (
    <Line name={nameWithSize(finding)} actions={findingActions(finding, act, at)} failure={failureAt(act, at)}>
      {yearlySaving > 0 && <Quiet>Could save about {dollars(yearlySaving)} a year</Quiet>}
      <Quiet>Paid {money(latest.price)} on {day(latest.on)}</Quiet>
      {(finding.priceNow > latest.price || finding.overQuote) && (
        <p className="text-ui-body text-alert-fg u-nums">SiteOne asks {money(finding.priceNow)} now{finding.overQuote ? `, over Mark's ${money(finding.overQuote.price)}` : ""}</p>
      )}
      {risePerUnit > 0 && <p className="text-ui-body text-alert-fg u-nums">Up from {money(lowest.price)} on {day(lowest.on)}</p>}
      {best && overpaidPerUnit > 0 && (
        <p className="text-ui-body font-medium u-nums">
          {betterPrice(best)}{" "}
          {safeExternalHref(best.url) && <a className="inline-flex min-h-11 items-center underline underline-offset-2" href={safeExternalHref(best.url)} target="_blank" rel="noopener noreferrer">See it</a>}
        </p>
      )}
      {ask != null && <p className="text-ui-body font-medium u-nums">Ask Mark for {money(ask)}</p>}
    </Line>
  );
}

// What it went up from: Mark's price when it is over that, else what we last paid, else what we first paid.
function riseFrom({ up, quote, last, first }) {
  if (up.quote > 0) return { price: quote.price, why: `Your price from Mark ${quote.ended ? "ended" : "ends"} ${day(quote.expiresOn)}` };
  const paid = up.last > 0 ? last : first;
  return { price: paid.price, why: `We paid ${money(paid.price)} on ${day(paid.on)}` };
}

function Rise({ line, act }) {
  const before = riseFrom(line);
  const at = `rise ${line.itemNumber}`;
  const choice = {
    key: line.key || `item:${line.itemNumber}`, name: line.name, itemNumber: line.itemNumber, size: line.size,
    seenPrice: line.price, wantedPrice: before.price, wantedFrom: "SiteOne", status: "open",
  };
  return (
    <Line name={line.name} actions={<Button disabled={act.busy} onClick={() => act.decide(choice, at)}>Add to my list for Mark</Button>} failure={failureAt(act, at)}>
      <p className="text-ui-body text-alert-fg u-nums">Up from {money(before.price)} to {money(line.price)}</p>
      <Quiet>{before.why}</Quiet>
    </Line>
  );
}

function Listed({ row, act }) {
  const at = `list ${row.id}`;
  const choices = [["asked", "I asked Mark"], ["bought", "Done"], ["skipped", "Remove"]];
  const actions = choices.filter(([status]) => status !== row.status).map(([status, label]) => (
    <Button key={status} variant="ghost" disabled={act.busy} onClick={() => act.decide({ ...row, status }, at)}>{label}</Button>
  ));
  return (
    <Line name={row.name} tag={<Badge>{row.status === "asked" ? "Asked Mark" : "To ask"}</Badge>} actions={actions} failure={failureAt(act, at)}>
      {row.wantedPrice != null && <Quiet>You want {money(row.wantedPrice)}</Quiet>}
      {row.priceNow != null && <Quiet>SiteOne shows {money(row.priceNow)}, read {day(row.readOn)}</Quiet>}
      {row.note && <Quiet>{row.note}</Quiet>}
    </Line>
  );
}

function Totals({ week }) {
  const share = week.overpaidPct == null ? "" : `, ${(week.overpaidPct * 100).toFixed(1)}%,`;
  const leftOut = week.skipped || []; // does not add up, or prints no sales tax: never compared
  return (
    <>
      <p className="mb-4 text-ui-body text-ink-secondary u-nums">
        We spent {money(week.spent)} at SiteOne since {day(week.from)}. {money(week.overpaid)}{share} was more than the best price we know.
        {week.savedFromList > 0 && ` Your list has saved ${money(week.savedFromList)} since ${day(week.savedFrom)}.`}
      </p>
      {leftOut.length > 0 && (
        <p className="mb-4 text-ui-body text-alert-fg u-nums">
          {leftOut.length === 1 ? "1 SiteOne invoice is" : `${leftOut.length} SiteOne invoices are`} left out of these totals:{" "}
          {leftOut.map(({ invoice, receivedOn }) => `${invoice} (${day(receivedOn)})`).join(", ")}
        </p>
      )}
    </>
  );
}

function Smaller({ items }) {
  if (!items.length) return null;
  return (
    <details className="mb-4">
      <summary className="cursor-pointer text-ui-body">Smaller ones ({items.length})</summary>
      <ul className="mt-2 grid list-none gap-1 p-0">
        {items.map((item) => (
          <li key={`${item.key} ${item.size}`} className="break-words text-ui-body text-ink-secondary u-nums">
            {item.name}: paid {money(item.latest.price)}{item.best && item.overpaidPerUnit > 0 ? `, ${betterPrice(item.best)}` : ""}
          </li>
        ))}
      </ul>
    </details>
  );
}

// Prices that went up: what we buy first, then what is only on Mark's sheets, folded away.
function Rises({ lines, act }) {
  const show = (line) => <Rise key={line.itemNumber} line={line} act={act} />;
  const bought = lines.filter((line) => line.boughtInYear > 0);
  const others = lines.filter((line) => !(line.boughtInYear > 0));
  return (
    <Section title="Went up at SiteOne" empty={bought.length ? null : "Nothing we bought this year went up."}>
      {bought.map(show)}
      {others.length > 0 && (
        <details className="p-4">
          <summary className="cursor-pointer text-ui-body">On Mark&apos;s sheets, not bought this year ({others.length})</summary>
          {others.map(show)}
        </details>
      )}
    </Section>
  );
}

const packPrice = ({ delivered, pack, store, rate, per }) => `${money(delivered)} for ${pack} at ${store}, ${money(rate)} ${per === "oz" ? "an ounce" : "each"}`;
const percent = (share) => `${Math.max(1, Math.round(Math.abs(share) * 100))}%`;

function Generic({ pair }) {
  const { brand, generic, on, verdict, brandPrice, genericPrice, lessPct } = pair;
  const cheaper = verdict === "cheaper";
  return (
    <Line name={generic} tag={<Badge tone={cheaper ? "neutral" : "alert"}>{cheaper ? `${percent(lessPct)} cheaper` : "Do not use"}</Badge>}>
      <Quiet>{packPrice(genericPrice)}</Quiet>
      <Quiet>{brand}: {packPrice(brandPrice)}</Quiet>
      {cheaper !== on && <Quiet>{on ? "Still switched on" : "Switched off now"}</Quiet>}
    </Line>
  );
}

// Is each approved generic cheaper than its brand, per ounce? Only a price on both sides is an answer.
function Generics({ pairs, possible }) {
  const known = pairs.filter((pair) => pair.verdict !== "no_price").sort((a, b) => b.lessPct - a.lessPct);
  const unknown = pairs.filter((pair) => pair.verdict === "no_price");
  return (
    <Section title="Generics against their brand" empty={known.length ? null : "No generic has a price on both sides yet."}>
      {known.map((pair) => <Generic key={`${pair.brandId} ${pair.generic}`} pair={pair} />)}
      {unknown.length > 0 && (
        <details className="p-4">
          <summary className="cursor-pointer text-ui-body">No price we can buy at now, do not buy yet ({unknown.length})</summary>
          <ul className="mt-2 grid list-none gap-1 p-0">
            {unknown.map((pair) => <li key={`${pair.brandId} ${pair.generic}`} className="break-words text-ui-body text-ink-secondary">{pair.generic}, for {pair.brand}</li>)}
          </ul>
        </details>
      )}
      {possible.length > 0 && (
        <CardBody>
          <h3 className="text-ui-body font-medium">Possible new ones, not approved</h3>
          {possible.map((row) => (
            <Quiet key={`${row.product} ${row.possible}`}>{row.possible} for {row.product}: {packPrice(row.possiblePrice)}, {percent(row.lessPct)} less</Quiet>
          ))}
        </CardBody>
      )}
    </Section>
  );
}

function WeekSections({ week, act }) {
  const { wentUp, endingSoon } = week.watch;
  return (
    <>
      <Totals week={week} />
      <Section title="This week" empty={week.week.length ? null : "Nothing worth $50 a year or more this week."}>
        {week.week.map((finding) => <Finding key={`${finding.key} ${finding.size}`} finding={finding} act={act} />)}
      </Section>
      <Smaller items={week.rest} />
      {wentUp.length > 0 && <Rises lines={wentUp} act={act} />}
      {endingSoon.length > 0 && (
        <Section title="Mark's price ends soon">
          {endingSoon.map((line) => <Line key={line.itemNumber} name={line.name}><Quiet>{money(line.quote.price)} until {day(line.quote.expiresOn)}</Quiet></Line>)}
        </Section>
      )}
      <Section title="My list for Mark" empty={week.myList.length ? null : "Nothing on your list. Mark sees nothing until you send it."}>
        {week.myList.length > 0 && <CardBody><Quiet>Emailed to you every Monday. Mark sees nothing until you send it.</Quiet></CardBody>}
        {week.myList.map((row) => <Listed key={row.id} row={row} act={act} />)}
      </Section>
      {week.generics && <Generics {...week.generics} />}
      {week.points && (
        <Section title="SiteOne points">
          <CardBody>
            <Quiet>{week.points.available.toLocaleString("en-US")} of the 4,500 needed to cash in{week.points.readOn ? `, read ${day(week.points.readOn)}` : ""}</Quiet>
          </CardBody>
        </Section>
      )}
    </>
  );
}

/** The top of the Price Match page: the search, what to do this week, what went up, and the owner's list for Mark. */
export default function PriceMatchWeek() {
  const [week, setWeek] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(null); // { at, message }: the row whose choice did not go through

  // Only the newest read is shown: one that started before a choice was saved must not put the old week back.
  const reads = useRef(0);
  const load = useCallback(async () => {
    const read = ++reads.current;
    try {
      const next = await adminFetch("/admin/price-match/week");
      if (read !== reads.current) return true;
      setWeek(next);
      setError(null);
      return true;
    } catch (err) {
      if (read === reads.current) setError(err.message || "Could not load this week's prices.");
      return false;
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  useVisiblePageRefresh(load, { intervalMs: 300000, enabled: !busy });

  // `at` names the row that was tapped: what went wrong is said there.
  const decide = useCallback(async (choice, at) => {
    setBusy(true);
    setFailed(null);
    try {
      await adminFetch("/admin/price-match/list", { method: "POST", body: JSON.stringify(choice) });
      // Saved. A refresh that fails says so on the row, which still shows what was there before.
      if (!(await load())) setFailed({ at, message: "Saved, but this list did not refresh." });
    } catch (err) {
      setFailed({ at, message: err.message || "Could not save that. Try again." });
    } finally {
      setBusy(false);
    }
  }, [load]);

  return (
    <div className="mb-6">
      <PriceMatchSearch list={week && { rows: week.myList, decide, busy, failed }} />
      {error && <ActionFeedback error onRetry={busy ? undefined : load} className="mb-4">{error}</ActionFeedback>}
      {week && <WeekSections week={week} act={{ decide, busy, failed }} />}
      {!week && !error && <p role="status" className="text-ui-body text-ink-secondary">Loading…</p>}
    </div>
  );
}
