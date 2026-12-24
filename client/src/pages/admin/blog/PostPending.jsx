// admin-ui-standard: v1
import React from "react";
import { ActionFeedback, UiSurface } from "../../../components/ui";

// The editor's place while a linked post loads, or when it can't be read.
export default function PostPending({ error, onRetry }) {
  if (!error) return <p role="status" className="m-0 py-8 text-center text-14 text-ink-secondary">Loading post...</p>;
  return (
    <UiSurface>
      <ActionFeedback error onRetry={onRetry}>Couldn&apos;t load this post: {error}</ActionFeedback>
    </UiSurface>
  );
}
