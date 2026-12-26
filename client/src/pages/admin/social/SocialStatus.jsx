// admin-ui-standard: v1
import React from "react";
import AdminLink from "../../../components/admin/AdminLink";
import { Button, Card } from "../../../components/ui";
import { formatETDateTime } from "../../../lib/timezone";

export function FailureAlert({ alert, onDismiss }) {
  if (!alert) return null;
  return (
    <Card role="alert" className="mb-4 flex items-center justify-between gap-3 p-4 text-14">
      <div className="min-w-0">
        <div className="font-medium text-alert-fg">{alert.message}</div>
        <div className="text-ink-secondary">Since {formatETDateTime(alert.raised_at, { dateStyle: "medium", timeStyle: "short" })}</div>
      </div>
      <Button variant="ghost" onClick={onDismiss}>Dismiss</Button>
    </Card>
  );
}

function stateOf({ paused, dryRun, enabled }) {
  if (paused) return "Automation is paused";
  if (dryRun) return "Dry run, nothing is posted";
  return enabled ? "Automation is on" : "Automation is off";
}

export function AutomationStatus({ automation, busy, onToggle }) {
  if (!automation) return null;
  const off = automation.enabled ? [
    !automation.rssAutopublish && "RSS",
    !automation.scheduledPosts && "Scheduled posts",
    !automation.newsletterAutoshare && "Newsletter",
  ].filter(Boolean) : [];
  return (
    <Card className="mb-4 flex items-center justify-between gap-3 p-4 text-14">
      <div className="min-w-0">
        <div className="font-medium text-ink-primary">{stateOf(automation)}</div>
        {off.length > 0 && <div className="text-ink-secondary">Off: {off.join(", ")}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-4">
        <AdminLink
          href="/admin/settings?tab=integrations&category=social"
          className="flex min-h-11 items-center font-medium text-[var(--waves-ocean)] u-focus-ring"
        >
          Integrations
        </AdminLink>
        {automation.enabled && (
          <Button loading={busy} onClick={onToggle}>{automation.paused ? "Resume" : "Pause"}</Button>
        )}
      </div>
    </Card>
  );
}
