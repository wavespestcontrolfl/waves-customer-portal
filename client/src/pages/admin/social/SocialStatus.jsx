// admin-ui-standard: v1
import React from "react";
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
  if (paused) return "Paused";
  if (dryRun) return "Dry run, nothing is posted";
  return enabled ? "Active" : "Disabled";
}

export function AutomationStatus({ automation, busy, onToggle }) {
  if (!automation) return null;
  const off = [
    !automation.rssAutopublish && "RSS",
    !automation.scheduledPosts && "Scheduled posts",
    !automation.newsletterAutoshare && "Newsletter",
  ].filter(Boolean);
  return (
    <Card className="mb-4 flex items-center justify-between gap-3 p-4 text-14">
      <div className="min-w-0">
        <div className="font-medium text-ink-primary">Automation: {stateOf(automation)}</div>
        {off.length > 0 && <div className="text-ink-secondary">Off: {off.join(", ")}</div>}
      </div>
      {automation.enabled && (
        <Button loading={busy} onClick={onToggle}>{automation.paused ? "Resume" : "Pause"}</Button>
      )}
    </Card>
  );
}
