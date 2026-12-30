// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { adminFetch } from "../../utils/admin-fetch";
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader, cn } from "../ui";
import { BesideProductPhoto } from "../ProductPhoto";
import { BarRows, Exhibit } from "../dashboard/exhibits";
import { count } from "../../lib/chartHeadlines";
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
// The portal's link look, a full tap tall and wide. A closed list opens on a line just as tall.
const LINK = "u-focus-ring inline-flex min-h-11 min-w-11 shrink-0 items-center justify-end text-ui-body text-ink-primary underline underline-offset-2";
const SUMMARY = "u-focus-ring cursor-pointer py-3 text-ui-body";

// A section with nothing in it is left out by whoever would show it.
function Section({ title, children }) {
  return (
    <Card className="mb-4 min-w-0 overflow-hidden">
      <CardHeader><h2 className="text-ui-body font-medium">{title}</h2></CardHeader>
      {children}
    </Card>
  );
}

// One item: its name, its facts, then its choices as [label, button props] on one row. The first choice is the
// yellow one. Three swipe on a phone; two share its width. A list of catalog products gives `productId` (null for an
// item outside the catalog), and each line then has its picture beside the name.
function Line({ name, tag, productId, children, actions = [], failure }) {
  const facts = (
    <>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="min-w-0 break-words text-ui-body font-medium">{name}</h3>
        {tag}
      </div>
      {children}
    </>
  );
  return (
    <div className="border-b border-hairline border-zinc-200 p-4 last:border-b-0">
      {productId === undefined ? facts : <BesideProductPhoto productId={productId} top enlarge={name}>{facts}</BesideProductPhoto>}
      {actions.length > 0 && (
        <div role="group" aria-label={`${name} choices`} className={cn("u-action-row mt-3 flex gap-2", actions.length > 2 && "u-mobile-slider")}>
          {actions.map(([label, props], index) => (
            <Button key={label} variant={index ? "row" : "primary"} className={actions.length === 2 ? "max-md:flex-1" : undefined} {...props}>{label}</Button>
          ))}
        </div>
      )}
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
  const choices = [["open", "Add to list"], ["bought", "Bought"], ["skipped", "Skip"]];
  return choices.filter(([status]) => status !== "bought" || (cheaper && best.action === "buy"))
    .map(([status, label]) => [label, { disabled: busy, onClick: () => decide({ ...base, status }, at) }]);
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
    <Line name={nameWithSize(finding)} productId={finding.productId} actions={findingActions(finding, act, at)} failure={failureAt(act, at)}>
      {yearlySaving > 0 && <Quiet>Could save about {dollars(yearlySaving)} a year</Quiet>}
      <Quiet>Paid {money(latest.price)} on {day(latest.on)}</Quiet>
      {(finding.priceNow > latest.price || finding.overQuote) && (
        <p className="text-ui-body text-alert-fg u-nums">SiteOne asks {money(finding.priceNow)} now{finding.overQuote ? `, over Mark's ${money(finding.overQuote.price)}` : ""}</p>
      )}
      {risePerUnit > 0 && <p className="text-ui-body text-alert-fg u-nums">Up from {money(lowest.price)} on {day(lowest.on)}</p>}
      {best && overpaidPerUnit > 0 && (
        <div className="flex items-center justify-between gap-3 md:justify-start">
          <p className="min-w-0 text-ui-body font-medium u-nums">{betterPrice(best)}</p>
          {safeExternalHref(best.url) && <a className={LINK} href={safeExternalHref(best.url)} target="_blank" rel="noopener noreferrer">See it</a>}
        </div>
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

function Rise({ line, act, pictures }) {
  const before = riseFrom(line);
  const at = `rise ${line.itemNumber}`;
  const choice = {
    key: line.key || `item:${line.itemNumber}`, name: line.name, itemNumber: line.itemNumber, size: line.size,
    seenPrice: line.price, wantedPrice: before.price, wantedFrom: "SiteOne", status: "open",
  };
  return (
    <Line name={line.name} productId={pictures ? line.productId : undefined} actions={[["Add to list", { disabled: act.busy, onClick: () => act.decide(choice, at) }]]} failure={failureAt(act, at)}>
      <p className="text-ui-body text-alert-fg u-nums">Up from {money(before.price)} to {money(line.price)}</p>
      <Quiet>{before.why}</Quiet>
    </Line>
  );
}

function Listed({ row, act }) {
  const at = `list ${row.id}`;
  const choices = [["asked", "Asked"], ["bought", "Done"], ["skipped", "Remove"]];
  const actions = choices.filter(([status]) => status !== row.status)
    .map(([status, label]) => [label, { disabled: act.busy, onClick: () => act.decide({ ...row, status }, at) }]);
  return (
    <Line name={row.name} productId={row.productId} tag={<Badge>{row.status === "asked" ? "Asked Mark" : "To ask"}</Badge>} actions={actions} failure={failureAt(act, at)}>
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
      {week.spent > 0 && (
        <p className="mb-4 text-ui-body text-ink-secondary u-nums">
          We spent {money(week.spent)} at SiteOne since {day(week.from)}. {money(week.overpaid)}{share} was more than the best price we know.
          {week.savedFromList > 0 && ` Your list has saved ${money(week.savedFromList)} since ${day(week.savedFrom)}.`}
        </p>
      )}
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
      <summary className={SUMMARY}>Smaller ones ({items.length})</summary>
      <ul className="m-0 grid list-none gap-1 p-0">
        {items.map((item) => (
          <li key={`${item.key} ${item.size}`} className="break-words text-ui-body text-ink-secondary u-nums">
            <BesideProductPhoto productId={item.productId} enlarge={item.name}>
              {item.name}: paid {money(item.latest.price)}{item.best && item.overpaidPerUnit > 0 ? `, ${betterPrice(item.best)}` : ""}
            </BesideProductPhoto>
          </li>
        ))}
      </ul>
    </details>
  );
}

// Prices that went up: what we buy first, then what is only on Mark's sheets, folded away. Only what we buy is in
// the catalog, so only those lines have a picture.
function Rises({ lines, act }) {
  const show = (line) => <Rise key={line.itemNumber} line={line} act={act} pictures={line.boughtInYear > 0} />;
  const bought = lines.filter((line) => line.boughtInYear > 0);
  const others = lines.filter((line) => !(line.boughtInYear > 0));
  return (
    <Section title="Went up at SiteOne">
      {bought.map(show)}
      {others.length > 0 && (
        <details>
          <summary className={cn(SUMMARY, "px-4")}>On Mark&apos;s sheets, not bought this year ({others.length})</summary>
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
    <Line name={generic} productId={pair.genericId} tag={<Badge tone={cheaper ? "neutral" : "alert"}>{cheaper ? `${percent(lessPct)} cheaper` : "Do not use"}</Badge>}>
      <Quiet>{packPrice(genericPrice)}</Quiet>
      <Quiet>{brand}: {packPrice(brandPrice)}</Quiet>
      {cheaper && !on && <Quiet>Switched off now</Quiet>}
      {!cheaper && on && <p className="text-ui-body text-alert-fg">Still switched on</p>}
    </Line>
  );
}

// What needs a decision comes first: a generic in use that is not cheaper, then a cheaper one that is switched off.
const decideFirst = ({ verdict, on }) => (verdict === "cheaper") === on ? 2 : Number(!on);

// Is each approved generic cheaper than its brand, per ounce? Only a price on both sides is an answer.
function Generics({ pairs, possible }) {
  const known = pairs.filter((pair) => pair.verdict !== "no_price").sort((a, b) => decideFirst(a) - decideFirst(b) || b.lessPct - a.lessPct);
  const unknown = pairs.filter((pair) => pair.verdict === "no_price");
  if (!pairs.length && !possible.length) return null;
  return (
    <Section title="Generics against their brand">
      {known.map((pair) => <Generic key={`${pair.brandId} ${pair.generic}`} pair={pair} />)}
      {unknown.length > 0 && (
        <details>
          <summary className={cn(SUMMARY, "px-4")}>No price we can buy at now, do not buy yet ({unknown.length})</summary>
          <ul className="m-0 grid list-none gap-1 px-4 pb-4">
            {unknown.map((pair) => (
              <li key={`${pair.brandId} ${pair.generic}`} className="break-words text-ui-body text-ink-secondary">
                <BesideProductPhoto productId={pair.genericId} enlarge={pair.generic}>{pair.generic}, for {pair.brand}</BesideProductPhoto>
              </li>
            ))}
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

// What to act on: this week's items, what went up, and the list for Mark.
function WeekLists({ week, act }) {
  const { wentUp, endingSoon } = week.watch;
  return (
    <>
      <Totals week={week} />
      {week.week.length > 0 && (
        <Section title="This week">
          {week.week.map((finding) => <Finding key={`${finding.key} ${finding.size}`} finding={finding} act={act} />)}
        </Section>
      )}
      <Smaller items={week.rest} />
      {wentUp.length > 0 && <Rises lines={wentUp} act={act} />}
      {endingSoon.length > 0 && (
        <Section title="Mark's price ends soon">
          {endingSoon.map((line) => <Line key={line.itemNumber} name={line.name} productId={line.productId}><Quiet>{money(line.quote.price)} until {day(line.quote.expiresOn)}</Quiet></Line>)}
        </Section>
      )}
      {week.myList.length > 0 && (
        <Section title="My list for Mark">
          {week.myList.map((row) => <Listed key={row.id} row={row} act={act} />)}
        </Section>
      )}
    </>
  );
}

// The words over the points bar, from its own numbers (how these rules work: lib/chartHeadlines.js).
const POINTS_TO_CASH_IN = 4500;
const pointsHeadline = ({ available, readOn }) => ({
  say: available >= POINTS_TO_CASH_IN ? "The SiteOne points are enough to cash in" : `${count(POINTS_TO_CASH_IN - available)} more SiteOne points are needed to cash in`,
  sub: `Points against the ${count(POINTS_TO_CASH_IN)} needed${readOn ? `, read ${day(readOn)}` : ""}`,
});

const WHY_NONE = {
  blocked: "Turned our check away", fetch_error: "Its page did not load", shape_changed: "Its page changed, needs a fix",
  no_candidate: "Did not have what we looked for", unverified: "No exact match for our product and size",
  non_usd: "Its price is not in US dollars", no_proof_url: "Gave no page to prove its price",
};

// Each store's newest answer from the daily check: how many prices, or why none.
function Stores({ stores }) {
  if (!stores?.length) return null;
  const gave = stores.filter((row) => row.prices > 0).length;
  return (
    <Section title="Stores checked">
      <details>
        <summary className={cn(SUMMARY, "px-4")}>{gave} of {stores.length} gave a price</summary>
        <ul className="m-0 grid list-none gap-1 px-4 pb-4">
          {stores.map((row) => (
            <li key={row.store} className="break-words text-ui-body text-ink-secondary u-nums">
              {row.store}: {row.prices > 0 ? `${count(row.prices)} ${row.prices === 1 ? "price" : "prices"}` : WHY_NONE[row.reason] || "No price"}, {day(row.on)}
            </li>
          ))}
        </ul>
      </details>
    </Section>
  );
}

// What to know, under the email: the generics check, the stores checked and the SiteOne points.
function WeekFacts({ week }) {
  return (
    <>
      {week.generics && <Generics {...week.generics} />}
      <Stores stores={week.stores} />
      {week.points && (
        <Card className="mb-4 min-w-0 overflow-hidden">
          <CardBody>
            <Exhibit card={false} headline={pointsHeadline(week.points)}>
              <BarRows max={POINTS_TO_CASH_IN} rows={[{ key: "points", label: "Points now", value: count(week.points.available), amount: week.points.available }]} />
            </Exhibit>
          </CardBody>
        </Card>
      )}
    </>
  );
}

/**
 * The Price Match page around its email part: the search, what to do this week, what went up and the owner's list for
 * Mark above it, the generics check and the SiteOne points under it. `children` is the email part, which has its own reads.
 */
export default function PriceMatchWeek({ children }) {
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
      {week && <WeekLists week={week} act={{ decide, busy, failed }} />}
      {!week && !error && <p role="status" className="mb-4 text-ui-body text-ink-secondary">Loading…</p>}
      {/* Read at the same time, shown once this week is above it: it never jumps down. */}
      <div hidden={!week && !error}>{children}</div>
      {week && <WeekFacts week={week} />}
    </div>
  );
}
