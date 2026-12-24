// admin-ui-standard: v1
import { useCallback, useEffect, useState } from "react";
import { ActionFeedback, Badge, Button, Card, useConfirmDialog } from "../ui";
import { formatETDateOnly } from "../../lib/timezone";

// PPC -> Routes: manual budget holds that are still active. The 7-day rule's
// editor left this screen on Dec 20, but a hold set before then still steers a
// live Google budget, so it stays on screen until it is released or expires.
// With no active hold (GET /admin/ads/gap-rule answers 404, or lists none)
// this renders nothing.

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function authHeaders() {
  return {
    Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
    "Content-Type": "application/json",
  };
}

async function errorText(res, fallback) {
  const body = await res.json().catch(() => null);
  return (body && body.error) || fallback;
}

const shortDate = (value) => formatETDateOnly(value, { month: "short", day: "numeric" });
const money = (n) => `$${Number(n || 0).toFixed(2)}`;

function holdLine(hold) {
  return `Held ${hold.mode === "stop" ? "off" : "on"} until ${shortDate(hold.until)}`;
}

function CampaignHold({ campaign, onChanged }) {
  const [confirm, confirmDialog] = useConfirmDialog();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const base = Number(campaign.daily_budget_base || 0);

  // Releasing can raise a live Google budget at once, so it asks first.
  async function clearHold() {
    const question = `Release the hold on ${campaign.campaign_name}? Its Google Ads budget can go back up to ${money(base)}/day.`;
    if (!(await confirm(question, { confirmLabel: "Release hold" }))) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`${API_BASE}/admin/ads/campaigns/${campaign.id}/hold`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      if (!res.ok) {
        setError(await errorText(res, "Could not clear the hold."));
        return;
      }
      await onChanged();
    } catch {
      setError("Could not clear the hold.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col [gap:8px] [padding:12px_0] border-t border-zinc-200">
      {confirmDialog}
      <div className="flex flex-wrap items-center [gap:8px]">
        <div className="text-ui-body font-medium text-zinc-900">{campaign.campaign_name}</div>
        <Badge tone="strong">{holdLine(campaign.hold)}</Badge>
      </div>
      <div className="text-ui-body text-ink-secondary">
        Budget now {money(campaign.daily_budget_current)}/day (full budget {money(base)}/day)
      </div>
      <div>
        <Button variant="ghost" disabled={busy} onClick={clearHold}>
          Back to automatic
        </Button>
      </div>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </div>
  );
}

export default function AdsGapRulePanel({ onHoldChanged }) {
  const [held, setHeld] = useState([]);
  const [failed, setFailed] = useState(false);

  // The error stays up until a retry answers: clearing it first would show
  // "no holds" while the read is still out.
  const load = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/admin/ads/gap-rule`, { headers: authHeaders() });
      // 404: the rule is off and no hold is active.
      if (res.status !== 404 && !res.ok) throw new Error(`HTTP ${res.status}`);
      const body = res.status === 404 ? null : await res.json();
      setHeld((Array.isArray(body?.campaigns) ? body.campaigns : []).filter((c) => c.hold));
      setFailed(false);
    } catch {
      // A hold steers live spend: a failed read must not look like "no holds".
      setHeld([]);
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (failed) {
    return (
      <Card className="p-4" aria-label="Active budget holds">
        <ActionFeedback error onRetry={load}>Budget holds did not load.</ActionFeedback>
      </Card>
    );
  }
  if (held.length === 0) return null;
  const handleChanged = async () => {
    await load();
    if (onHoldChanged) await onHoldChanged();
  };
  return (
    <Card className="p-4" aria-label="Active budget holds">
      <div className="flex flex-col [gap:12px]">
        <div className="text-ui-body font-medium text-zinc-900">Active budget holds</div>
        <div className="text-ui-body text-ink-secondary">These manual holds are still honored by automatic budget checks until cleared or expired.</div>
        <div className="flex flex-col">{held.map((c) => <CampaignHold key={c.id} campaign={c} onChanged={handleChanged} />)}</div>
      </div>
    </Card>
  );
}
