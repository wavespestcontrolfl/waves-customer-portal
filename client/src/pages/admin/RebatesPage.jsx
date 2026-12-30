// admin-ui-standard: v1
// Every rebate, points and early-order program we know of: what to do now, what we are owed, what is open and what comes
// back each year. It joins and claims nothing by itself.
import { useCallback, useEffect, useRef, useState } from "react";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { adminFetch } from "../../utils/admin-fetch";
import { safeExternalHref } from "./inventoryCompactHelpers";
import { ActionFeedback, Badge, Button, Card, CardHeader, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, UiSurface } from "../../components/ui";

const money = (value) => `$${Number(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const Quiet = ({ children }) => <p className="break-words text-ui-body text-ink-secondary u-nums">{children}</p>;
const LINK = "u-focus-ring inline-flex min-h-11 min-w-11 shrink-0 items-center justify-end text-ui-body text-ink-primary underline underline-offset-2";
const SUMMARY = "u-focus-ring cursor-pointer px-4 py-3 text-ui-body";

const SECTIONS = [["now", "Do now"], ["owed", "Owed to us"], ["joined", "Joined"], ["open", "Open now"], ["later", "Comes back"]];
// Folded away: programs whose minimum is far over what we buy, and what was skipped.
const FOLDED = [["big", "Too big for us"], ["skipped", "Skipped"]];

// The one date that decides what to do next. A date worked out from past years says "usually".
function dateText({ group, opensOn, closesOn, expected, claimBy, today }) {
  if (group === "later" || (group !== "owed" && opensOn > today)) return opensOn ? `${expected ? "Usually opens" : "Opens"} ${day(opensOn)}` : null;
  if (group === "owed") return claimBy ? `Claim by ${day(claimBy)}` : null;
  return closesOn ? `${expected ? "Usually ends" : "Ends"} ${day(closesOn)}` : null;
}

// A deadline to act on that nobody has read on the program's own page yet.
const isUnproven = ({ group, closesOn, expected, confirmed }) => group === "now" && Boolean(closesOn) && !expected && !confirmed;

function productText(products) {
  const shown = products.slice(0, 3).join(", ");
  return products.length > 3 ? `${shown} and ${products.length - 3} more` : shown;
}

// What can be done with a program, as [label, what it saves]. "Owed", "Paid" and "Redeemed" are about dollars, so they ask.
function choicesOf({ group, kind, status, claimed }) {
  if (group === "owed") return [["Paid", "paid"], ...(claimed ? [] : [["Claimed", "claimed"]]), ["Edit", "owed"]];
  if (group === "skipped") return [["Undo", "new"]];
  if (group === "big" || (group === "later" && status !== "joined")) return [];
  if (status !== "joined") return [["Joined", "joined"], ["Skip", "skipped"]];
  return kind === "points" ? [["Redeemed", "paid"]] : [["Owed", "owed"], ["Leave", "new"]];
}

function Program({ program, act }) {
  const { id, name, benefit, products, step, owed, claimed, group } = program;
  const when = dateText({ ...program, today: act.today });
  const href = safeExternalHref(program.url);
  const failure = act.failed?.id === id ? act.failed.message : null;
  const actions = choicesOf(program);
  return (
    <li className="border-b border-hairline border-zinc-200 p-4 last:border-b-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="min-w-0 break-words text-ui-body font-medium">{name}</h3>
        {when && <Badge tone={group === "now" ? "alert" : "neutral"}>{when}</Badge>}
      </div>
      {step && <p className="text-ui-body font-medium text-alert-fg">{step}</p>}
      {owed > 0 && <p className="text-ui-body font-medium u-nums">{money(owed)}{claimed ? ", claimed" : ""}</p>}
      <div className="flex items-center justify-between gap-3 md:justify-start">
        <p className="min-w-0 break-words text-ui-body text-ink-primary u-nums">{benefit}</p>
        {href && <a className={LINK} href={href} target="_blank" rel="noopener noreferrer" aria-label={`See ${name}`}>See it</a>}
      </div>
      {products.length > 0 && <Quiet>For {productText(products)}</Quiet>}
      {isUnproven(program) && <Quiet>Date not confirmed</Quiet>}
      {actions.length > 0 && (
        <div role="group" aria-label={`${name} choices`} className="u-action-row mt-3 flex gap-2">
          {actions.map(([label, action], index) => (
            <Button key={action} variant={index || action === "new" ? "row" : "primary"} className={actions.length > 1 ? "max-md:flex-1" : undefined} disabled={act.busy} onClick={() => act.choose(program, action)}>{label}</Button>
          ))}
        </div>
      )}
      {failure && <p role="alert" className="mt-2 text-ui-body text-alert-fg">{failure}</p>}
    </li>
  );
}

function Section({ title, programs, act }) {
  if (!programs.length) return null;
  return (
    <Card className="mb-4 min-w-0 overflow-hidden">
      <CardHeader><h2 className="text-ui-body font-medium">{title}</h2></CardHeader>
      <ul className="m-0 list-none p-0">{programs.map((program) => <Program key={program.id} program={program} act={act} />)}</ul>
    </Card>
  );
}

const QUESTIONS = {
  owed: { title: "How much are we owed?", save: "Save", date: "Claim by" },
  paid: { title: "How much did we get?", save: "Save", date: "Paid on" },
};

// What has been paid, newest first. Undo takes back one entered by mistake.
function PaidList({ paid, act }) {
  if (!paid.length) return null;
  const total = paid.reduce((sum, { amount }) => sum + amount, 0);
  return (
    <details>
      <summary className={SUMMARY}>Paid to us ({money(total)})</summary>
      <Card className="mb-4 min-w-0 overflow-hidden">
        <ul className="m-0 list-none p-0">
          {paid.map(({ id, name, amount, paidOn }) => (
            <li key={id} className="flex items-center justify-between gap-3 border-b border-hairline border-zinc-200 p-4 last:border-b-0">
              <div className="min-w-0">
                <h3 className="break-words text-ui-body font-medium">{name}</h3>
                <Quiet>{money(amount)}, {day(paidOn)}</Quiet>
                {act.failed?.id === id && <p role="alert" className="text-ui-body text-alert-fg">{act.failed.message}</p>}
              </div>
              <Button variant="row" disabled={act.busy} aria-label={`Undo ${name}`} onClick={() => act.undo(id)}>Undo</Button>
            </li>
          ))}
        </ul>
      </Card>
    </details>
  );
}

function Folded({ title, programs, act }) {
  if (!programs.length) return null;
  return (
    <details>
      <summary className={SUMMARY}>{title} ({programs.length})</summary>
      <Card className="mb-4 min-w-0 overflow-hidden"><ul className="m-0 list-none p-0">{programs.map((program) => <Program key={program.id} program={program} act={act} />)}</ul></Card>
    </details>
  );
}

// Dollars owed or paid, with the one date that goes with them.
function MoneyDialog({ asking, busy, failure, onClose, onSave }) {
  const { program, action } = asking;
  const { title, save, date } = QUESTIONS[action];
  const paid = action === "paid";
  const [amount, setAmount] = useState(String(program.owed || ""));
  const [on, setOn] = useState((paid ? asking.today : program.claimBy) || "");
  const ready = Number(amount) > 0 && (!paid || on);
  return (
    <Dialog open onClose={onClose}>
      <form onSubmit={(event) => { event.preventDefault(); if (ready) onSave({ amount: Number(amount), on: on || null }); }}>
        <DialogHeader onClose={onClose}><DialogTitle>{title}</DialogTitle></DialogHeader>
        <DialogBody className="grid gap-4">
          <p className="text-ui-body font-medium">{program.name}</p>
          <Field label="Amount"><Input type="number" inputMode="decimal" min="0.01" step="0.01" value={amount} onChange={(event) => setAmount(event.target.value)} /></Field>
          <Field label={date}><Input type="date" value={on} onChange={(event) => setOn(event.target.value)} /></Field>
          {failure && <p role="alert" className="text-ui-body text-alert-fg">{failure}</p>}
        </DialogBody>
        <DialogFooter><Button type="submit" variant="primary" disabled={!ready || busy}>{save}</Button></DialogFooter>
      </form>
    </Dialog>
  );
}

export default function RebatesPage() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(null); // { id, message }: said on the row that was tapped
  const [asking, setAsking] = useState(null);

  // Only the newest read is shown: one that started before a choice was saved must not put the old list back.
  const reads = useRef(0);
  const load = useCallback(async () => {
    const read = ++reads.current;
    try {
      const next = await adminFetch("/admin/rebates");
      if (read === reads.current) { setData(next); setError(null); }
      return true;
    } catch (err) {
      if (read === reads.current) setError(err.message || "The rebates did not load.");
      return false;
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  useVisiblePageRefresh(load, { intervalMs: 300000, enabled: !busy && !asking });

  // The answer to a save is the new list. A save that fails keeps the box open with what was typed.
  const save = async (id, send) => {
    setBusy(true);
    setFailed(null);
    reads.current += 1;
    try {
      setData(await send());
      setAsking(null);
    } catch (err) {
      setFailed({ id, message: err.message || "That did not save. Reload the page to see what it shows now." });
    } finally {
      setBusy(false);
    }
  };
  const decide = (program, action, extra = {}) => save(program.id, () => adminFetch(`/admin/rebates/${program.id}`, { method: "POST", body: JSON.stringify({ action, ...extra }) }));
  const choose = (program, action) => {
    setFailed(null);
    return QUESTIONS[action] ? setAsking({ program, action, today: data.today, requestId: crypto.randomUUID() }) : decide(program, action);
  };
  const act = { busy, failed, choose, today: data?.today, undo: (id) => save(id, () => adminFetch(`/admin/rebates/paid/${id}`, { method: "DELETE" })) };
  const inGroup = (group) => (data?.programs || []).filter((program) => program.group === group);

  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      {error && <ActionFeedback error onRetry={busy ? undefined : load} className="mb-4">{error}</ActionFeedback>}
      {!data && !error && <p role="status" className="text-ui-body text-ink-secondary">Loading…</p>}
      {SECTIONS.map(([group, title]) => <Section key={group} title={title} act={act} programs={inGroup(group)} />)}
      <PaidList paid={data?.paid || []} act={act} />
      {FOLDED.map(([group, title]) => <Folded key={group} title={title} act={act} programs={inGroup(group)} />)}
      {data?.notRead?.length > 0 && (
        <details>
          <summary className={SUMMARY}>Pages we could not read ({data.notRead.length})</summary>
          <div className="px-4 pb-4"><Quiet>{data.notRead.join(", ")}</Quiet></div>
        </details>
      )}
      {asking && <MoneyDialog asking={asking} busy={busy} failure={failed?.message} onClose={() => setAsking(null)} onSave={(extra) => decide(asking.program, asking.action, { ...extra, requestId: asking.requestId })} />}
    </UiSurface>
  );
}
