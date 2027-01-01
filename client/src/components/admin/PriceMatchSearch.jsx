// admin-ui-standard: v1
// "Find a better price" (owner plan 2026-12-23): the prices we hold for one product and its approved generics, per ounce with
// delivery counted. It asks no store; the one thing it can do is put the item on the owner's list for Mark.
import { useRef, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";
import { safeExternalHref } from "../../pages/admin/inventoryCompactHelpers";
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader, SearchInput } from "../ui";
import { BesideProductPhoto } from "../ProductPhoto";
import { BrandName } from "./BrandLogo";

const money = (value) => `$${Number(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const Quiet = ({ children }) => <p className="text-ui-body text-ink-secondary u-nums">{children}</p>;
// The portal's link look, a full tap tall and wide.
const LINK = "u-focus-ring inline-flex min-h-11 min-w-11 items-center text-ui-body text-ink-primary underline underline-offset-2";

function delivery({ price, shipping, deliveryKnown }) {
  if (!deliveryKnown) return "delivery cost not known";
  if (!shipping) return "delivery counted";
  if (shipping.amount <= 0) return shipping.estimated ? "delivery probably free, our guess" : "no delivery cost";
  return `${money(price)} plus ${shipping.estimated ? "about " : ""}${money(shipping.amount)} delivery${shipping.estimated ? ", our guess" : ""}`;
}

// Against the last price paid for the same number of ounces. Pennies either way are the same price.
function against(lessThanPaid) {
  if (lessThanPaid == null || Math.abs(lessThanPaid) < 0.5) return null;
  return lessThanPaid > 0 ? `${money(lessThanPaid)} less than we last paid` : `${money(-lessThanPaid)} more than we last paid`;
}

// Why a cheap line is not the best one.
function caution({ generic, approvedOn, action, seller, sellerKnown }) {
  if (generic && !approvedOn) return "Not an approved generic now. Do not buy it.";
  if (action === "not_cheaper") return "Not shown to cost less than its brand. Do not buy it.";
  if (generic && action !== "buy") return "Not ready to buy yet. Ask Mark to match it.";
  if (action !== "buy") return "The listing does not say if it is the brand or a generic. Check it first.";
  if (sellerKnown) return `Sold by ${seller}.`;
  return seller ? `Sold by ${seller}, not by the store itself. Check it first.` : null;
}

// Whether a row of the list is about this item. The same rule as sameItem in services/price-scan/my-list.js: SiteOne's number
// when both have one, else the product and size.
const container = (size) => size?.slice(size.indexOf("|") + 1);
const isListed = (ask) => (row) => (row.itemNumber && ask.itemNumber
  ? row.itemNumber === ask.itemNumber && (!row.size || container(row.size) === container(ask.size))
  : row.key === ask.key && (row.size ?? null) === (ask.size ?? null));

function AskMark({ ask: { offerId, ...ask }, list }) {
  if (list.rows.some(isListed(ask))) return <Quiet>On your list for Mark</Quiet>;
  const at = `search ${offerId}`;
  return (
    <>
      <Button variant="primary" className="mt-2" disabled={list.busy} onClick={() => list.decide({ ...ask, status: "open" }, at)}>Add to list</Button>
      {list.failed?.at === at && <p role="alert" className="mt-2 text-ui-body text-alert-fg">{list.failed.message}</p>}
    </>
  );
}

// What it comes to once a rebate we joined is paid. The price above it stays the one that is compared.
const AfterRebate = ({ offer: { rebate, delivered } }) => rebate && <Quiet>{money(delivered - rebate.off)} after rebate</Quiet>;

function Offer({ offer, best, ask, list }) {
  const href = safeExternalHref(offer.url);
  const note = caution(offer);
  const each = offer.rate ? `, ${money(offer.rate)} ${offer.per === "oz" ? "an oz" : "each"}` : "";
  const compared = against(offer.lessThanPaid);
  return (
    <li className="border-b border-hairline border-zinc-200 p-4 last:border-b-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="min-w-0 break-words text-ui-body font-medium">{offer.name}</h3>
        {best && <Badge tone="strong">Best price</Badge>}
      </div>
      <p className="text-ui-body font-medium u-nums">{money(offer.delivered)}{offer.deliveryKnown ? " delivered" : " before delivery"}{offer.pack ? ` for ${offer.pack}` : ""}{each}</p>
      <AfterRebate offer={offer} />
      {compared && <p className="text-ui-body text-ink-primary u-nums">{compared}</p>}
      <Quiet><BrandName name={offer.store} />{offer.branch ? `, ${offer.branch}` : ""} · {delivery(offer)} · checked {day(offer.checkedOn)}{offer.found ? " by the weekly check" : ""}</Quiet>
      {offer.generic && offer.approvedOn && <Quiet>Generic, same ingredient as {offer.brand}. You approved it {day(offer.approvedOn)}.</Quiet>}
      {note && <Quiet>{note}</Quiet>}
      {href && <a className={LINK} href={href} target="_blank" rel="noopener noreferrer">See it</a>}
      {ask && list && <div><AskMark ask={ask} list={list} /></div>}
    </li>
  );
}

// A deal email to look at before buying. It changes no price here: the code is untested, and the item may not be in the sale.
function Deal({ deal: { store, subject, receivedOn, endsOn, codes, namesItem } }) {
  return (
    <li>
      <p className="break-words text-ui-body text-ink-primary u-nums">Deal email from {store}, {day(receivedOn)}: {subject}</p>
      <Quiet>
        {namesItem ? "Names this item. Check that the sale covers it." : "For a whole order. Check its terms."}
        {endsOn ? ` Ends ${day(endsOn)}.` : " No end date given."}
        {codes.length > 0 && ` Not tested: ${codes.length > 1 ? "codes" : "code"} ${codes.join(", ")}.`}
        {" Not counted in the prices below."}
      </Quiet>
    </li>
  );
}

function Result({ result: { product, offers, best, paid, ask, deals = [] }, list }) {
  const onlyGenerics = offers.length > 0 && offers.every((offer) => offer.generic) && !product.genericOf.length;
  return (
    <Card className="min-w-0 overflow-hidden">
      <CardHeader><BesideProductPhoto productId={product.id} enlarge={product.name}><h2 className="text-ui-body font-medium">{product.name}</h2></BesideProductPhoto></CardHeader>
      <CardBody>
        {product.genericOf.length > 0 && <Quiet>Approved generic for {product.genericOf.join(" and ")}</Quiet>}
        {paid.map((line) => <Quiet key={`${line.title} ${line.on}`}>We last paid SiteOne {money(line.price)}{line.perOz ? ` (${money(line.perOz)} an oz)` : ""} for {line.name} on {day(line.on)}</Quiet>)}
        {!paid.length && <Quiet>Not on a SiteOne invoice this year</Quiet>}
        {deals.length > 0 && <ul className="m-0 grid list-none gap-2 p-0 py-2" aria-label="Deals">{deals.map((deal) => <Deal key={`${deal.store} ${deal.receivedOn} ${deal.subject}`} deal={deal} />)}</ul>}
        {!offers.length && <Quiet>We have no price for {product.name} from the last 90 days that we could buy at.</Quiet>}
        {onlyGenerics && <Quiet>No other current price on file for {product.name} itself</Quiet>}
        {offers.length > 0 && !best && <Quiet>No clear best price yet. See the note on each one.</Quiet>}
      </CardBody>
      {offers.length > 0 && <ul className="m-0 list-none p-0" aria-label="Prices">{offers.map((offer) => <Offer key={offer.id} offer={offer} best={offer.id === best} ask={ask?.offerId === offer.id ? ask : null} list={list} />)}</ul>}
    </Card>
  );
}

function Matches({ matches, result, onPick }) {
  if (!matches.length) return result ? null : <Quiet>Nothing in inventory has that name or number.</Quiet>;
  return (
    <div>
      <Quiet>{result ? "Also in inventory" : "Which one?"}</Quiet>
      <Card className="mt-2 min-w-0 overflow-hidden">
        <ul className="m-0 list-none p-0">
          {matches.map((match) => (
            <li key={match.id} className="border-b border-hairline border-zinc-200 last:border-b-0">
              <Button variant="ghost" className="h-auto w-full !justify-start whitespace-normal py-2 text-left" onClick={() => onPick(match)}>
                <BesideProductPhoto productId={match.id} as="span">{match.name}</BesideProductPhoto>
              </Button>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

export default function PriceMatchSearch({ list }) {
  const [typed, setTyped] = useState("");
  const [found, setFound] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const turn = useRef(0); // only the newest search may answer

  const search = async (query) => {
    turn.current += 1;
    const mine = turn.current;
    setBusy(true);
    setError(null);
    setFound(null);
    try {
      const answer = await adminFetch(`/admin/price-match/search?${new URLSearchParams(query)}`);
      if (mine === turn.current) setFound(answer);
    } catch (err) {
      if (mine === turn.current) setError(err.message || "The search did not finish. Try again.");
    } finally {
      if (mine === turn.current) setBusy(false);
    }
  };
  const submit = (event) => {
    event.preventDefault();
    search({ q: typed.trim() });
  };
  const pick = ({ id, name }) => {
    setTyped(name);
    search({ id });
  };

  return (
    <section className="mb-6 grid min-w-0 gap-4" aria-label="Find a better price">
      <form className="flex items-center gap-2" role="search" onSubmit={submit}>
        <SearchInput className="flex-1" aria-label="Find a better price" value={typed} maxLength={100} onChange={(event) => setTyped(event.target.value)} />
        <Button type="submit" variant="primary" disabled={busy || typed.trim().length < 2}>{busy ? "Looking…" : "Find"}</Button>
      </form>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {found?.result && <Result key={found.result.product.id} result={found.result} list={list} />}
      {found && <Matches matches={found.matches} result={found.result} onPick={pick} />}
    </section>
  );
}
