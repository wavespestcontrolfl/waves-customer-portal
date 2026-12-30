// admin-ui-standard: v1
/** The owner's AI subscriptions, with the other AI charges and the API cost beside them (owner 2026-12-30).
 * GET /admin/agents/subscriptions (server/services/ai-subscriptions.js) works them out from the charges in the books. */
import { useState } from "react";
import { SourceLabel } from "../../../components/admin/brandMarks";
import { ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, UiSurface } from "../../../components/ui";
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

function Row({ company, name, under, amount, when, onOpen }) {
  const Tag = onOpen ? "button" : "div";
  return (
    <li>
      <Tag {...(onOpen ? { type: "button", onClick: onOpen } : {})} className={`flex w-full items-start justify-between gap-3 border-0 bg-transparent px-4 py-3 text-left ${onOpen ? "cursor-pointer u-focus-ring" : ""}`}>
        <span className="min-w-0 flex-1">
          <SourceLabel kind={company} className="text-16 font-medium text-ink-primary">{name}</SourceLabel>
          {under && <span className="mt-1 block text-14 text-ink-secondary [overflow-wrap:anywhere]">{under}</span>}
        </span>
        <span className="shrink-0 text-right">
          <span className="block text-16 font-medium text-ink-primary u-nums">{price(amount)}</span>
          <span className="mt-1 block text-14 text-ink-secondary">{when}</span>
        </span>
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
  <Row key={sub.id} company={sub.company} name={fullName(sub)} under={sub.account || "Which account?"} amount={sub.amount} when={WHEN[sub.state](sub)} onOpen={() => onOpen(sub)} />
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

// The books name neither the plan nor the account. The card and the days it was charged say which one this is.
function SubscriptionDialog({ sub, onClose, onSaved }) {
  const [plan, setPlan] = useState(sub.plan || "");
  const [account, setAccount] = useState(sub.account || "");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(null);
  const save = async (event) => {
    event.preventDefault();
    setSaving(true);
    setFailed(null);
    try {
      await adminFetch(`/admin/agents/subscriptions/${sub.id}`, { method: "PUT", body: JSON.stringify({ plan, account }) });
      onSaved();
    } catch (err) {
      setFailed(err.status ? `Not saved. ${err.message}` : "The connection dropped, so this may not have saved. Save again.");
      setSaving(false);
    }
  };
  return (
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
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={saving}>Save</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

function Subscriptions({ read, onOpen }) {
  const { subscriptions, stopped, other, api } = read;
  return (
    <div className="grid grid-cols-1 gap-4">
      <CostFigures subscriptions={subscriptions} api={api} />
      <Section title="Every month">{subscriptionRows(subscriptions, onOpen)}</Section>
      <Section title="Not charged again">{subscriptionRows(stopped, onOpen)}</Section>
      <Section title="Other charges, last 30 days">
        {other.map((c) => <Row key={c.name} company={c.company} name={c.name} amount={c.amount} when={day(c.last)} />)}
      </Section>
    </div>
  );
}

export default function AgentSubscriptionsTab() {
  const { value: read, error, known, reread } = useKeptRead("agents:subscriptions", () => adminFetch("/admin/agents/subscriptions"), { anyWidth: true });
  const [open, setOpen] = useState(null);
  return (
    <UiSurface density="comfortable" className="grid grid-cols-1 gap-4 pb-6">
      {error && <ActionFeedback error onRetry={reread}>Subscriptions did not load.</ActionFeedback>}
      {!read && !error && <PhoneListLoading>Loading subscriptions…</PhoneListLoading>}
      {read && <HoldUntilFresh held={!known}><Subscriptions read={read} onOpen={setOpen} /></HoldUntilFresh>}
      {open && <SubscriptionDialog key={open.id} sub={open} onClose={() => setOpen(null)} onSaved={() => { setOpen(null); reread(); }} />}
    </UiSurface>
  );
}
