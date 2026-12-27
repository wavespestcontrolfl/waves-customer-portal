// admin-ui-standard: v1
import React from "react";
import { ActionFeedback, Card, CloseButton } from "../../../components/ui";
import { formatETDateTime } from "../../../lib/timezone";

export function FailureAlert({ alert, busy, onDismiss }) {
  if (!alert) return null;
  return (
    <Card role="alert" className="mb-4 flex items-center justify-between gap-3 p-4 text-14">
      <div className="min-w-0">
        <div className="font-medium text-alert-fg">{alert.message}</div>
        <div className="text-ink-secondary">Since {formatETDateTime(alert.raised_at, { dateStyle: "medium", timeStyle: "short" })}</div>
      </div>
      <CloseButton label="Dismiss" disabled={busy} onClick={onDismiss} />
    </Card>
  );
}

// Shown only when a post would not go out as the page says.
function heldBack({ enabled, paused, dryRun, scheduledPosts }) {
  if (!enabled) return "Posting is off";
  if (paused) return "Posting is paused";
  if (dryRun) return "Test mode: nothing is posted";
  return scheduledPosts ? "" : "Scheduled posts are off";
}

export function PostingState({ automation }) {
  const words = automation && heldBack(automation);
  return words ? <ActionFeedback error className="mb-4">{words}</ActionFeedback> : null;
}
