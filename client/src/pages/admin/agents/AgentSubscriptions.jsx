// admin-ui-standard: v1
/** The owner's AI subscriptions, with the other AI charges and the API cost beside them (owner 2026-12-30).
 * GET /admin/agents/subscriptions (server/services/ai-subscriptions.js) works them out from the charges in the books. The API
 * credit left on each account is what he typed (server/services/ai-credits.js). */
import { useState } from "react";
import { SourceLabel } from "../../../components/admin/brandMarks";
import { ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, FormGrid, Input, Select, UiSurface, useConfirmDialog } from "../../../components/ui";
import useKeptRead from "../../../hooks/useKeptRead";
import { HoldUntilFresh, PhoneListLoading } from "../../../hooks/usePhoneListReturn";
import { formatETDateOnly } from "../../../lib/timezone";
import { adminFetch } from "../../../utils/admin-fetch";
import { RowList } from "./AgentChecks";
import { apiCostWords, subscriptionWords } from "./agentHeadlines";
import { Bars, Fig, Swipe } from "./charts";
import { dollars, groupBy } from "./usage";

const COMPANIES = { anthropic: "Claude", openai: "ChatGPT", gemini: "Gemini" };
const day = (date) => formatETDateOnly(date, { month: "short", day: "numeric" });
const price = (amount) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", trailingZeroDisplay: "stripIfInteger" }).format(amount);
const WHEN = {
  renews: (sub) => `Renews ${day(sub.due)}`,
  due: (sub) => `Was due ${day(sub.due)}`,
  stopped: (sub) => `Last charged ${day(sub.last)}`,
};

function Row({ company, name, under, note, amount, when, onOpen }) {
  const Tag = onOpen ? "button" : "div";
  return (
    <li>
      <Tag {...(onOpen ? { type: "button", onClick: onOpen } : {})} className={`block w-full border-0 bg-transparent px-4 py-3 text-left ${onOpen ? "cursor-pointer u-focus-ring" : ""}`}>
        <span className="flex items-start justify-between gap-3 text-16 font-medium text-ink-primary">
          <SourceLabel kind={company} className="min-w-0">{name}</SourceLabel>
          {amount && <span className="shrink-0 u-nums">{amount}</span>}
        </span>
        <span className="mt-1 flex items-start justify-between gap-3 text-14 text-ink-secondary">
          <span className="min-w-0 [overflow-wrap:anywhere]">{under}</span>
          {when && <span className="shrink-0">{when}</span>}
        </span>
        {note && <span className="mt-1 block text-14 text-ink-secondary">{note}</span>}
      </Tag>
    </li>
  );
}

function Section({ title, children }) {
  if (!children.length) return null;
  return (
    <section aria-label={title}>
      <h2 className="mb-2 mt-0 text-16 font-semibold text-ink-primary">{title}</h2>
      <RowList>{children}</RowList>
    </section>
  );
}

const fullName = (sub) => [sub.name, sub.plan].filter(Boolean).join(" ");
const subscriptionRows = (subs, onOpen) => subs.map((sub) => (
  <Row key={sub.id} company={sub.company} name={fullName(sub)} under={sub.account || "Which account?"} amount={price(sub.amount)} when={WHEN[sub.state](sub)} onOpen={() => onOpen(sub)} />
));

function CostFigures({ subscriptions, api }) {
  const byName = [...groupBy(subscriptions, (s) => s.name)]
    .map(([name, subs]) => ({ name, company: subs[0].company, amount: subs.reduce((t, s) => t + s.amount, 0) }))
    .sort((a, b) => b.amount - a.amount);
  if (!byName.length && !api?.companies.length) return null;
  const bar = (key, company, name, amount) => ({ key, label: <SourceLabel kind={company}>{name}</SourceLabel>, amount, text: dollars(amount) });
  return (
    <Swipe label="Cost by company">
      {byName.length > 0 && (
        <Fig key="subscriptions" {...subscriptionWords(byName)}>
          <Bars rows={byName.map((c) => bar(c.name, c.company, c.name, c.amount))} />
        </Fig>
      )}
      {api?.companies.length > 0 && (
        <Fig key="api" {...apiCostWords(api, (company) => COMPANIES[company] || "Other")}>
          <Bars rows={api.companies.map((c) => bar(c.company || "other", c.company, COMPANIES[c.company] || "Other", c.usd))} />
        </Fig>
      )}
    </Swipe>
  );
}

// After its day a plan's credit is renewed and any other is gone, so the amount he typed is no longer what is left.
const creditRow = (credit) => {
  const { left, total, expiresOn, over, plan } = credit;
  const ends = over && plan ? "Renewed" : over ? "Expired" : "Expires";
  return {
    company: credit.company, name: COMPANIES[credit.company], under: credit.account, note: over ? null : `As of ${day(credit.notedOn)}`,
    amount: over ? null : `${price(left)}${total ? ` of ${price(total)}` : ""}`, when: expiresOn && `${ends} ${day(expiresOn)}`,
  };
};

function Credits({ credits, onOpen }) {
  return (
    <section aria-label="API credit left">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 className="m-0 text-16 font-semibold text-ink-primary">API credit left</h2>
        <Button size="sm" onClick={() => onOpen({})}>Add</Button>
      </div>
      {credits.length > 0 && <RowList>{credits.map((c) => <Row key={c.id} {...creditRow(c)} onOpen={() => onOpen(c)} />)}</RowList>}
    </section>
  );
}

// One save or delete at a time. A dropped connection does not say whether it happened.
function useSend(onSaved) {
  const [busy, setBusy] = useState(null);
  const [failed, setFailed] = useState(null);
  const send = async (doing, work) => {
    setBusy(doing);
    setFailed(null);
    try {
      await work();
      onSaved();
    } catch (err) {
      setFailed(err.status ? `Not ${doing}. ${err.message}` : `The connection dropped, so this may already be ${doing}. Close this and look.`);
      setBusy(null);
    }
  };
  return { busy, failed, send };
}

const CREDIT_BOXES = ["company", "account", "left", "total", "expiresOn", "plan", "price"];
function CreditDialog({ credit, onClose, onSaved }) {
  const [form, setForm] = useState(() => Object.fromEntries(CREDIT_BOXES.map((key) => [key, String(credit[key] ?? "")])));
  const { busy, failed, send } = useSend(onSaved);
  const [confirm, confirmDialog] = useConfirmDialog();
  const box = (key) => ({ value: form[key], onChange: (e) => setForm((was) => ({ ...was, [key]: e.target.value })) });
  const save = (event) => {
    event.preventDefault();
    const body = JSON.stringify(form);
    send("saved", () => (credit.id
      ? adminFetch(`/admin/agents/credits/${credit.id}`, { method: "PUT", body })
      : adminFetch("/admin/agents/credits", { method: "POST", body })));
  };
  const remove = async () => {
    if (await confirm(`Delete this ${COMPANIES[credit.company]} credit for ${credit.account}?`, { confirmLabel: "Delete" })) {
      send("deleted", () => adminFetch(`/admin/agents/credits/${credit.id}`, { method: "DELETE" }));
    }
  };
  return (
    <>
      <Dialog open size="sm" onClose={onClose}>
        <form onSubmit={save}>
          <DialogHeader onClose={onClose}><DialogTitle>API credit left</DialogTitle></DialogHeader>
          <DialogBody className="grid gap-4">
            <Field label="Company">
              <Select {...box("company")} required>
                <option value="" disabled>Pick one</option>
                {Object.entries(COMPANIES).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
              </Select>
            </Field>
            <Field label="Account"><Input {...box("account")} required maxLength={120} autoCapitalize="none" autoCorrect="off" spellCheck={false} /></Field>
            <FormGrid>
              <Field label="Credit left"><Input {...box("left")} required inputMode="decimal" /></Field>
              <Field label="Out of"><Input {...box("total")} inputMode="decimal" /></Field>
            </FormGrid>
            <Field label="Expires"><Input {...box("expiresOn")} type="date" /></Field>
            <FormGrid>
              <Field label="Plan"><Input {...box("plan")} maxLength={60} /></Field>
              <Field label="Plan price"><Input {...box("price")} inputMode="decimal" /></Field>
            </FormGrid>
            {failed && <ActionFeedback error>{failed}</ActionFeedback>}
          </DialogBody>
          <DialogFooter>
            {credit.id && <Button type="button" variant="ghost" loading={busy === "deleted"} disabled={Boolean(busy)} onClick={remove}>Delete</Button>}
            <Button type="submit" loading={busy === "saved"} disabled={Boolean(busy)}>Save</Button>
          </DialogFooter>
        </form>
      </Dialog>
      {confirmDialog}
    </>
  );
}

// The books name neither the plan nor the account. The card and the days it was charged say which one this is.
function SubscriptionDialog({ sub, onClose, onSaved }) {
  const [plan, setPlan] = useState(sub.plan || "");
  const [account, setAccount] = useState(sub.account || "");
  const { busy, failed, send } = useSend(onSaved);
  const [confirm, confirmDialog] = useConfirmDialog();
  const save = (event) => {
    event.preventDefault();
    send("saved", () => adminFetch(`/admin/agents/subscriptions/${sub.id}`, { method: "PUT", body: JSON.stringify({ plan, account }) }));
  };
  const remove = async () => {
    const ask = `Remove ${fullName(sub)} from this list?${sub.hasCredit ? " Its API credit goes too." : ""} This does not cancel the plan, and a new charge brings it back.`;
    if (await confirm(ask, { confirmLabel: "Remove" })) {
      send("removed", () => adminFetch(`/admin/agents/subscriptions/${sub.id}`, { method: "DELETE" }));
    }
  };
  return (
    <>
      <Dialog open size="sm" onClose={onClose}>
        <form onSubmit={save}>
          <DialogHeader onClose={onClose}><DialogTitle><SourceLabel kind={sub.company}>{sub.name}</SourceLabel></DialogTitle></DialogHeader>
          <DialogBody className="grid gap-4">
            <Field label="Account"><Input value={account} maxLength={120} autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(e) => setAccount(e.target.value)} /></Field>
            <Field label="Plan"><Input value={plan} maxLength={60} onChange={(e) => setPlan(e.target.value)} /></Field>
            <ul aria-label="Charges" className="m-0 list-none p-0 text-14 text-ink-primary">
              {sub.charges.map((c) => (
                <li key={c.day} className="flex justify-between gap-3 py-1">
                  <span>{day(c.day)}{c.card && <span className="text-ink-secondary">{`, card ${c.card}`}</span>}</span>
                  <span className="u-nums">{price(c.amount)}</span>
                </li>
              ))}
            </ul>
            {failed && <ActionFeedback error>{failed}</ActionFeedback>}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" loading={busy === "removed"} disabled={Boolean(busy)} onClick={remove}>Remove</Button>
            <Button type="submit" loading={busy === "saved"} disabled={Boolean(busy)}>Save</Button>
          </DialogFooter>
        </form>
      </Dialog>
      {confirmDialog}
    </>
  );
}

function Subscriptions({ read, onOpen, onCredit }) {
  const { subscriptions, stopped, other, api, credits } = read;
  // A plan with no charge in the books is known only from its saved credit, so that is what opens.
  const open = (sub) => (sub.creditOnly ? onCredit(credits.find((c) => c.id === sub.id)) : onOpen(sub));
  return (
    <div className="grid grid-cols-1 gap-4">
      <CostFigures subscriptions={subscriptions} api={api} />
      <Section title="Every month">{subscriptionRows(subscriptions, open)}</Section>
      <Credits credits={credits} onOpen={onCredit} />
      <Section title="Not charged again">{subscriptionRows(stopped, open)}</Section>
      <Section title="Other charges, last 30 days">
        {other.map((c) => <Row key={c.name} company={c.company} name={c.name} amount={price(c.amount)} when={day(c.last)} />)}
      </Section>
    </div>
  );
}

export default function AgentSubscriptionsTab() {
  const { value: read, error, known, reread } = useKeptRead("agents:subscriptions", () => adminFetch("/admin/agents/subscriptions"), { anyWidth: true });
  const [open, setOpen] = useState(null);
  const [credit, setCredit] = useState(null);
  return (
    <UiSurface density="comfortable" className="grid grid-cols-1 gap-4 pb-6">
      {error && <ActionFeedback error onRetry={reread}>Subscriptions did not load.</ActionFeedback>}
      {!read && !error && <PhoneListLoading>Loading subscriptions…</PhoneListLoading>}
      {read && <HoldUntilFresh held={!known}><Subscriptions read={read} onOpen={setOpen} onCredit={setCredit} /></HoldUntilFresh>}
      {open && <SubscriptionDialog key={open.id} sub={open} onClose={() => setOpen(null)} onSaved={() => { setOpen(null); reread(); }} />}
      {credit && <CreditDialog key={credit.id || "new"} credit={credit} onClose={() => setCredit(null)} onSaved={() => { setCredit(null); reread(); }} />}
    </UiSurface>
  );
}
