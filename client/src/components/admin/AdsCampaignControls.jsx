// admin-ui-standard: v1
import { useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import {
  ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, useConfirmDialog,
} from "../ui";

// Pause, Start and Budget on a PPC campaign row. Google Search campaigns only:
// Local Services and Meta are read-only in the portal (routes/admin-ads.js).

const DAYS_IN_WEEK = 7;
// Google caps a month's charge at 30.4 times the daily budget.
const DAYS_IN_MONTH = 30.4;

const money = (n) => `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const cents = (n) => Math.round(n * 100) / 100;

async function post(campaign, action, body = {}) {
  let res;
  try {
    res = await adminFetch(`/admin/ads/campaigns/${campaign.id}/${action}`, { method: "POST", body });
  } catch {
    throw new Error("No answer from the portal. Reload to see whether it changed.");
  }
  const answer = await res.json().catch(() => null);
  if (!res.ok || !answer) throw new Error(answer?.error || "Could not change the campaign. Reload to see its status.");
  return answer;
}

// A typed amount in dollars, or null when it is not one above zero.
function amountOf(text) {
  const clean = text.replace(/[$,\s]/g, "");
  if (!/^(\d+\.?\d{0,2}|\.\d{1,2})$/.test(clean)) return null;
  const amount = Number(clean);
  return amount > 0 ? amount : null;
}

function BudgetDialog({ campaign, onClose, onSaved }) {
  const start = Number(campaign.daily_budget_base ?? campaign.daily_budget_current) || 0;
  const [day, setDay] = useState(start ? start.toFixed(2) : "");
  const [week, setWeek] = useState(start ? (start * DAYS_IN_WEEK).toFixed(2) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const daily = amountOf(day);

  function typeDay(text) {
    const amount = amountOf(text);
    setDay(text);
    setWeek(amount ? (amount * DAYS_IN_WEEK).toFixed(2) : "");
  }
  function typeWeek(text) {
    const amount = amountOf(text);
    setWeek(text);
    setDay(amount ? cents(amount / DAYS_IN_WEEK).toFixed(2) : "");
  }
  async function save(event) {
    event.preventDefault();
    if (!daily || busy) return;
    setBusy(true);
    setError("");
    try {
      onSaved(await post(campaign, "budget", { budget: daily }));
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }
  const close = () => { if (!busy) onClose(); };

  return (
    <Dialog open size="sm" onClose={close}>
      <DialogHeader onClose={close} closeDisabled={busy}><DialogTitle>{campaign.campaign_name}</DialogTitle></DialogHeader>
      <form onSubmit={save}>
        <DialogBody className="grid gap-3">
          <div className="grid grid-cols-2 gap-3">
            <Field label="Dollars a day">
              <Input autoFocus autoComplete="off" inputMode="decimal" value={day} disabled={busy} onChange={(e) => typeDay(e.target.value)} />
            </Field>
            <Field label="Dollars a week">
              <Input autoComplete="off" inputMode="decimal" value={week} disabled={busy} onChange={(e) => typeWeek(e.target.value)} />
            </Field>
          </div>
          {daily && <p className="m-0 text-ui-body text-ink-primary">Google can charge up to {money(daily * DAYS_IN_MONTH)} a month.</p>}
          {error && <ActionFeedback error>{error}</ActionFeedback>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
          <Button type="submit" loading={busy} disabled={!daily || daily === start}>Save</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

export default function AdsCampaignControls({ campaign, onChanged }) {
  const [confirm, confirmDialog] = useConfirmDialog();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [held, setHeld] = useState(null);
  if (campaign.platform !== "google_ads") return null;
  const running = campaign.status === "active";

  async function switchCampaign() {
    const question = running
      ? `Pause ${campaign.campaign_name}? Its ads stop showing on Google.`
      : `Start ${campaign.campaign_name}? It can spend ${money(campaign.daily_budget_current || 0)} a day.`;
    if (!(await confirm(question, { confirmLabel: running ? "Pause" : "Start" }))) return;
    setBusy(true);
    setError("");
    try {
      const { campaign: saved, googleAdsUpdated } = await post(campaign, running ? "pause" : "enable");
      onChanged(campaign.id, { status: saved.status });
      if (campaign.platform_campaign_id && !googleAdsUpdated) setError("Changed in the portal only. Google Ads is not connected.");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  // A throttled campaign keeps its lower live amount; the new one is its full budget.
  function budgetSaved({ newBudget, effectiveBudget }) {
    setEditing(false);
    setError("");
    setHeld(effectiveBudget < newBudget ? { newBudget, effectiveBudget } : null);
    onChanged(campaign.id, { daily_budget_base: newBudget, daily_budget_current: effectiveBudget });
  }

  return (
    <div className="flex flex-col gap-2">
      {confirmDialog}
      {editing && <BudgetDialog campaign={campaign} onClose={() => setEditing(false)} onSaved={budgetSaved} />}
      <div className="grid grid-cols-2 gap-2 sm:flex">
        <Button aria-label={`Budget for ${campaign.campaign_name}`} disabled={busy} onClick={() => setEditing(true)}>Budget</Button>
        <Button variant="row" aria-label={`${running ? "Pause" : "Start"} ${campaign.campaign_name}`} loading={busy} onClick={switchCampaign}>
          {running ? "Pause" : "Start"}
        </Button>
      </div>
      {held && <ActionFeedback>Saved at {money(held.newBudget)} a day. Google stays at {money(held.effectiveBudget)} a day while this campaign is held down.</ActionFeedback>}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </div>
  );
}
