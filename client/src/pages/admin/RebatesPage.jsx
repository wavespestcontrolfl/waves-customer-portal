// admin-ui-standard: v1
// Every rebate, points and early-order program we know of: what to do now, what we are owed, what is open and what comes
// back each year. It joins and claims nothing by itself.
import { useState } from "react";
import ActionSlider from "../../components/admin/ActionSlider";
import { BrandLogo } from "../../components/admin/BrandLogo";
import KeptRows from "../../components/admin/KeptRows";
import { ProductPhotoById } from "../../components/ProductPhoto";
import useKeptRead from "../../hooks/useKeptRead";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { makerLogo } from "../../lib/makerBrands";
import { adminFetch } from "../../utils/admin-fetch";
import { safeExternalHref } from "./inventoryCompactHelpers";
import { ActionFeedback, Badge, Button, Card, CardHeader, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, UiSurface } from "../../components/ui";

const money = (value) => `$${Number(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });

const SECTIONS = [["now", "Do now"], ["owed", "Owed to us"], ["joined", "Joined"], ["open", "Open now"], ["later", "Comes back"], ["big", "Too big for us"], ["skipped", "Skipped"]];

// The one date that decides what to do next. A date worked out from past years says "usually", and one to act on that
// nobody has read on the program's own page yet says so.
function dateText({ group, opensOn, closesOn, expected, confirmed, claimBy, today }) {
  if (group === "big" || group === "skipped") return null;
  if (group === "owed") return claimBy ? `Claim by ${day(claimBy)}` : null;
  if (opensOn > today) return `${expected ? "Usually opens" : "Opens"} ${day(opensOn)}`;
  if (!closesOn) return null;
  return `${expected ? "Usually ends" : "Ends"} ${day(closesOn)}${group === "now" && !expected && !confirmed ? ", not confirmed" : ""}`;
}

// What can be done with a program, as [label, what it saves]. "Owed", "Paid", "Edit" and "Redeemed" are about dollars, so they ask.
function choicesOf({ group, kind, status, claimed }) {
  if (group === "owed") return [["Paid", "paid"], ...(claimed ? [] : [["Claimed", "claimed"]]), ["Edit", "owed"]];
  if (group === "skipped") return [["Undo", "new"]];
  if (group === "big" || (group === "later" && status !== "joined")) return [];
  if (status !== "joined") return [["Joined", "joined"], ["Skip", "skipped"]];
  return kind === "points" ? [["Redeemed", "paid"]] : [["Owed", "owed"], ["Leave", "new"]];
}

// The program's own page first, named by what there is to do on it.
function actionsOf(program, act) {
  const href = safeExternalHref(program.url);
  const choices = choicesOf(program).map(([label, action]) => ({ key: action, label, quiet: ["skipped", "new"].includes(action), disabled: act.busy, onClick: () => act.choose(program, action) }));
  const opens = href && choices.length > 0 && !["owed", "skipped"].includes(program.group);
  return opens ? [{ key: "open", label: program.step || "Open", onClick: () => window.open(href, "_blank", "noopener,noreferrer") }, ...choices] : choices;
}

function Products({ products }) {
  return (
    <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0">
      {products.map(({ id, name }) => <li key={id} className="flex items-center gap-1 text-ui-body text-ink-secondary"><ProductPhotoById productId={id} size={28} />{name}</li>)}
    </ul>
  );
}

function Row({ name, brand, when, urgent, failure, children }) {
  return (
    <li className="flex gap-3 border-b border-hairline border-zinc-200 p-4 last:border-b-0">
      <BrandLogo name={brand} logo={makerLogo(brand)} size="md" />
      <div className="grid min-w-0 flex-1 gap-1">
        <div className="flex min-w-0 flex-col items-start md:flex-row md:items-baseline md:justify-between md:gap-x-3">
          <h3 className="min-w-0 break-words text-ui-body font-medium">{name}</h3>
          {when && <Badge tone={urgent ? "alert" : "neutral"}>{when}</Badge>}
        </div>
        {children}
        {failure && <p role="alert" className="text-ui-body text-alert-fg">{failure}</p>}
      </div>
    </li>
  );
}

function Program({ program, act }) {
  const { id, name, store, benefit, products, owed, claimed, group } = program;
  const actions = actionsOf(program, act);
  return (
    <Row name={name} brand={store || name} when={dateText({ ...program, today: act.today })} urgent={group === "now"} failure={act.failed?.id === id && act.failed.message}>
      {owed > 0 ? <p className="text-ui-body font-medium u-nums">{money(owed)}{claimed ? ", claimed" : ""}</p> : benefit && <p className="break-words text-ui-body text-ink-primary u-nums">{benefit}</p>}
      {["now", "open"].includes(group) && products.length > 0 && <Products products={products} />}
      <ActionSlider label={`${name} choices`} actions={actions} className="mt-2 justify-start" />
    </Row>
  );
}

function Block({ title, total, children }) {
  return (
    <Card className="mb-4 min-w-0 overflow-hidden">
      <CardHeader className="flex items-baseline justify-between gap-3"><h2 className="text-ui-body font-medium">{title}</h2>{total && <p className="text-ui-body font-medium u-nums">{total}</p>}</CardHeader>
      <ul className="m-0 list-none p-0">{children}</ul>
    </Card>
  );
}

// What has been paid, newest first. Undo takes back one entered by mistake.
function PaidList({ paid, act }) {
  if (!paid.length) return null;
  return (
    <Block title="Paid to us" total={money(paid.reduce((sum, { amount }) => sum + amount, 0))}>
      {paid.map(({ id, name, brand, amount, paidOn }) => (
        <Row key={id} name={name} brand={brand} when={day(paidOn)} failure={act.failed?.id === id && act.failed.message}>
          <div className="flex items-center justify-between gap-3">
            <p className="text-ui-body font-medium u-nums">{money(amount)}</p>
            <Button variant="ghost" disabled={act.busy} aria-label={`Undo ${name}`} onClick={() => act.undo(id)}>Undo</Button>
          </div>
        </Row>
      ))}
    </Block>
  );
}

const QUESTIONS = {
  owed: { title: "How much are we owed?", save: "Save", date: "Claim by" },
  paid: { title: "How much did we get?", save: "Save", date: "Paid on" },
};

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
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(null); // { id, message }: said on the row that was tapped
  const [asking, setAsking] = useState(null);
  const read = useKeptRead("inventory:rebates", () => adminFetch("/admin/rebates"), { anyWidth: true });
  useVisiblePageRefresh(read.reread, { intervalMs: 300000, enabled: !busy && !asking });

  // The answer to a save is the new list. A save that fails keeps the box open with what was typed. The rows are locked
  // while the list is being read, so no older list can land on top of the answer.
  const save = async (id, send) => {
    setBusy(true);
    setFailed(null);
    try {
      const next = await send();
      read.change(() => next);
      setAsking(null);
    } catch (err) {
      setFailed({ id, message: err.message || "That did not save. Reload the page to see what it shows now." });
    } finally {
      setBusy(false);
    }
  };
  const decide = (program, action, extra = {}) => save(program.id, () => adminFetch(`/admin/rebates/${program.id}`, { method: "POST", body: JSON.stringify({ action, ...extra }) }));
  const { programs = [], paid = [], today } = read.value || {};
  const choose = (program, action) => {
    setFailed(null);
    return QUESTIONS[action] ? setAsking({ program, action, today, requestId: crypto.randomUUID() }) : decide(program, action);
  };
  const act = { busy, failed: asking ? null : failed, choose, today, undo: (id) => save(id, () => adminFetch(`/admin/rebates/paid/${id}`, { method: "DELETE" })) };

  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      <KeptRows read={read} what="rebates" failed={(message, retry) => <ActionFeedback error onRetry={retry}>{message}</ActionFeedback>}>
        {SECTIONS.map(([group, title]) => {
          const rows = programs.filter((program) => program.group === group);
          return rows.length > 0 && <Block key={group} title={title}>{rows.map((program) => <Program key={program.id} program={program} act={act} />)}</Block>;
        })}
        <PaidList paid={paid} act={act} />
      </KeptRows>
      {asking && <MoneyDialog asking={asking} busy={busy} failure={failed?.message} onClose={() => setAsking(null)} onSave={(extra) => decide(asking.program, asking.action, { ...extra, requestId: asking.requestId })} />}
    </UiSurface>
  );
}
