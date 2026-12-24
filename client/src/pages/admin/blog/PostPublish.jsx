// admin-ui-standard: v1
import React from "react";
import ActionSlider from "../../../components/admin/ActionSlider";
import { ActionFeedback, Badge, Card, CardBody, CardHeader, CardTitle, UiSurface } from "../../../components/ui";

// Visual state machine for the blog → GitHub PR → Cloudflare preview → merge →
// live pipeline. Each `astro_status` offers only its next steps.
const STATES = {
  draft: { label: "Draft", actions: ["publish"] },
  pr_open: { label: "Preview open", tone: "strong", actions: ["refresh", "approve"] },
  build_failed: { label: "Build failed", tone: "alert", actions: ["refresh", "retry"], showsError: true },
  merged: { label: "Merged", actions: ["refresh", "update", "unpublish"], showsError: true, note: "Live build in progress." },
  live: { label: "Live", actions: ["update", "unpublish"], showsError: true },
  publish_failed: { label: "Publish failed", tone: "alert", actions: ["retry"], showsError: true },
  unpublish_pending: { label: "Unpublish pending", actions: ["refresh", "remove"] },
  // On the site, but never through this pipeline (the posts brought over from
  // the old site). Publishing one opens an update of its live page.
  published: { label: "Published", actions: ["update"] },
};

// Save writes only the portal row. Once a post has a PR or a live page, the
// site keeps its own copy, so the editor says where a saved edit stops instead
// of letting a merge ship the older text silently.
const LIVE_COPY = "Saved edits stay in the portal until you click Preview update. No need to unpublish the live page.";
const SAVE_STOPS_AT_PORTAL = {
  pr_open: "Saved edits do not update this preview. Go live publishes the preview as it is.",
  merged: LIVE_COPY,
  live: LIVE_COPY,
  unpublish_pending: "Saved edits do not reach the site. This post is being removed.",
};

function siteLink(status, post) {
  if (status === "pr_open" || status === "build_failed") return { href: post.astro_preview_url, label: "Open preview" };
  if (status === "merged") return { href: post.astro_live_url, label: "Expected live URL" };
  if (status === "live") return { href: post.astro_live_url, label: "View live" };
  return {};
}

function panelActions({ onPublish, onMerge, onRefresh, onUnpublish, publishing, merging, refreshing, unpublishing, saving }) {
  // Nothing here starts while a save is on its way: a publish saves first, and two saves must not cross.
  const step = (busy, busyLabel, label, onClick) => ({ label: busy ? busyLabel : label, disabled: busy || saving, onClick });
  // An update and a removal must not race.
  const changingLive = publishing || unpublishing || saving;
  return {
    publish: step(publishing, "Opening PR…", "Create preview", onPublish),
    retry: step(publishing, "Retrying…", "Retry", onPublish),
    refresh: step(refreshing, "Checking…", "Refresh status", onRefresh),
    approve: step(merging, "Merging…", "Go live", onMerge),
    remove: step(merging, "Removing…", "Remove from site", onMerge),
    update: { ...step(publishing, "Opening update PR…", "Preview update", onPublish), disabled: changingLive },
    unpublish: { ...step(unpublishing, "Opening revert PR…", "Unpublish", onUnpublish), disabled: changingLive, quiet: true },
  };
}

// A lone action fills the phone row, as a pair shares it.
const ALONE = "min-w-0 [overflow-wrap:anywhere] max-md:flex-1";
const fillWhenAlone = (actions) => {
  const shown = actions.filter(Boolean);
  return shown.length === 1 ? [{ ...shown[0], className: ALONE }] : shown;
};

function PublishFacts({ note, link }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-14 text-ink-secondary empty:hidden">
      {note && <span>{note}</span>}
      {link.href && (
        <a
          href={link.href}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-h-11 items-center font-medium text-[var(--waves-ocean)] u-focus-ring"
        >
          {link.label}
        </a>
      )}
    </div>
  );
}

export function PublishPanel({ post, actionError, ...handlers }) {
  const pipeline = post.astro_status || "draft";
  const status = pipeline === "draft" && post.status === "published" ? "published" : pipeline;
  const state = STATES[status] || { ...STATES.draft, actions: [] };
  const available = panelActions(handlers);
  return (
    <UiSurface>
      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Publishing</CardTitle>
          <Badge tone={state.tone}>{state.label}</Badge>
        </CardHeader>
        <CardBody className="grid gap-3">
          <PublishFacts note={state.note} link={siteLink(status, post)} />
          {state.showsError && post.astro_publish_error && (
            <p className="m-0 text-14 text-alert-fg [overflow-wrap:anywhere]">{post.astro_publish_error}</p>
          )}
          {actionError && <ActionFeedback error>{actionError}</ActionFeedback>}
          <ActionSlider label="Publishing actions" actions={fillWhenAlone(state.actions.map((key) => ({ key, ...available[key] })))} />
        </CardBody>
      </Card>
    </UiSurface>
  );
}

export function EditorActions({ status, sharing, saving, note, onSave, onShare }) {
  // Share only for LIVE posts: the server enforces the same gate (409
  // otherwise). Sharing a draft or pending post publishes a dead 404 link to
  // every enabled platform.
  const share = status === "live" && {
    key: "share", label: sharing ? "Sharing..." : "Share to social", disabled: sharing, onClick: onShare,
  };
  return (
    <UiSurface className="grid gap-3">
      {SAVE_STOPS_AT_PORTAL[status] && (
        <p className="m-0 text-14 text-ink-secondary">{SAVE_STOPS_AT_PORTAL[status]}</p>
      )}
      <ActionSlider
        label="Post actions"
        actions={fillWhenAlone([{ key: "save", label: "Save", loading: saving, onClick: onSave }, share])}
      />
      {note && <ActionFeedback error={note.error}>{note.text}</ActionFeedback>}
    </UiSurface>
  );
}
