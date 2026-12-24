// admin-ui-standard: v1
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import React, { useState, useEffect, useRef, Suspense } from "react";
import { lazyPanel } from "../../components/LazyPanel";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import { confirmLeaveIfGuarded } from "../../lib/navigation-guard";
import {
  Newspaper,
} from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import PostAudit from "./blog/PostAudit";
import PostList from "./blog/PostList";
import PostByline from "./blog/PostByline";
import PostSuggestions from "./blog/PostSuggestions";
import PostPending from "./blog/PostPending";
import { PostBasics, PostContent } from "./blog/PostDetails";
import { EditorActions, PublishPanel } from "./blog/PostPublish";

// Content Engine is folded into this page as the Autopilot tab rather than
// living as its own Marketing nav item; rendered `embedded` so its own
// AdminCommandHeader is suppressed and this page's header stays singular.
// Lazy-loaded to match ContentCalendar so heavy optional surfaces stay out
// of the base blog chunk.
const AutonomousContentReviewPage = lazyPanel(
  () => import("./AutonomousContentReviewPage"),
);

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const HUB_BLOG_TARGET_SITES = ["wavespestcontrol.com"];

async function parseAdminResponse(response) {
  const text = await response.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function adminFetch(path) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
  }).then(parseAdminResponse);
}
function adminPost(path, body) {
  return fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  }).then(parseAdminResponse);
}
function adminPut(path, body) {
  return fetch(`${API_BASE}${path}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  }).then(parseAdminResponse);
}

// Fields only the server changes: lifecycle status, Astro state and the hero
// URL. Image, status-refresh and merge responses merge just these into the
// editor, so a title or body the operator has not saved yet survives them.
const SERVER_OWNED_FIELDS = new Set([
  "status",
  "publish_status",
  "featured_image_url",
]);
function serverOwnedFields(row) {
  return Object.fromEntries(
    Object.entries(row || {}).filter(
      ([key]) => key.startsWith("astro_") || SERVER_OWNED_FIELDS.has(key),
    ),
  );
}

// =========================================================================
// POST EDITOR / DETAIL VIEW
// =========================================================================
const toArray = (v) => {
  if (Array.isArray(v)) return v;
  if (!v) return [];
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? p : [];
    } catch {
      return [];
    }
  }
  return [];
};

// What Save sends. Leaving asks only while one of these differs from the last
// saved copy; a status refresh changes none of them.
const SAVED_FIELDS = [
  "title", "content", "meta_description", "keyword", "tag", "author_slug", "reviewer_slug",
  "technically_reviewed_at", "fact_checked_at", "category", "post_type", "hero_image_alt",
  "service_areas_tag", "related_services",
];
const LIST_FIELDS = new Set(["service_areas_tag", "related_services"]);
const fieldText = (row, key) =>
  LIST_FIELDS.has(key) ? JSON.stringify(toArray(row[key])) : String(row[key] ?? "");

function PostEditor({ post, onClose }) {
  const { ask, dialog } = useAdminDialogs();
  const [editing, setEditing] = useState(post);
  const [saved, setSaved] = useState(post);
  const [saving, setSaving] = useState(false);
  const savingNow = useRef(false);
  const [closeOnSave, setCloseOnSave] = useState(false);
  // A refused Save or the answer to Share, shown beside those buttons.
  const [saveNote, setSaveNote] = useState(null);
  const [panelError, setPanelError] = useState("");
  const [astroPublishing, setAstroPublishing] = useState(false);
  const [astroMerging, setAstroMerging] = useState(false);
  const [astroRefreshing, setAstroRefreshing] = useState(false);
  const [astroUnpublishing, setAstroUnpublishing] = useState(false);
  const [authors, setAuthors] = useState([]);
  const [serviceAreas, setServiceAreas] = useState([]);
  // The server hands these over already parsed, or null when the stored text is unreadable.
  const optimization = post.optimization_suggestions;

  useEffect(() => {
    adminFetch("/admin/content/authors")
      .then((d) => setAuthors(d.authors || []))
      .catch(() => setAuthors([]));
    fetch(`${API_BASE}/public/service-areas`)
      .then((r) => r.json())
      .then((d) => setServiceAreas(d.serviceAreas || []))
      .catch(() => setServiceAreas([]));
  }, []);

  const serviceAreaTags = toArray(editing.service_areas_tag);
  const relatedServices = toArray(editing.related_services);
  const patch = (fields) => setEditing((prev) => ({ ...prev, ...fields }));
  const unsaved = SAVED_FIELDS.some((key) => fieldText(editing, key) !== fieldText(saved, key));
  useUnsavedLeaveGuard(unsaved, undefined, {
    samePageKeepsWork: (url) => url.searchParams.get("post") === String(post.id),
  });

  // Save goes back to the list, as it always has. This runs after the leave
  // guard has let go of the saved edits. Typing done while the save was on its
  // way is still unsaved, so the post stays open instead.
  useEffect(() => {
    if (!closeOnSave) return;
    setCloseOnSave(false);
    if (!unsaved) onClose();
  }, [closeOnSave, unsaved, onClose]);

  // Answers whether the row was saved, so a publish can go on or stop. One save
  // at a time: the buttons are off meanwhile, and so is this handler.
  const handleSave = async ({ thenClose = false } = {}) => {
    if (savingNow.current) return false;
    savingNow.current = true;
    const sent = editing;
    setSaving(true);
    setSaveNote(null);
    try {
      const updated = await adminPut(`/admin/content/blog/${post.id}`, {
        title: editing.title,
        content: editing.content,
        meta_description: editing.meta_description,
        keyword: editing.keyword,
        tag: editing.tag,
        status: editing.status,
        author_slug: editing.author_slug || null,
        reviewer_slug: editing.reviewer_slug || null,
        technically_reviewed_at: editing.technically_reviewed_at || null,
        fact_checked_at: editing.fact_checked_at || null,
        category: editing.category || null,
        post_type: editing.post_type || null,
        service_areas_tag: serviceAreaTags,
        related_services: relatedServices,
        target_sites: HUB_BLOG_TARGET_SITES,
        hero_image_alt: editing.hero_image_alt || null,
      });
      if (!updated.post)
        throw new Error("Save response did not include a post");
      setSaved({ ...sent, ...updated.post });
      // Only a field left alone since the tap takes the server's copy.
      setEditing((prev) => {
        const next = { ...prev, ...updated.post };
        for (const key of SAVED_FIELDS) if (prev[key] !== sent[key]) next[key] = prev[key];
        return next;
      });
      setCloseOnSave(thenClose);
      return true;
    } catch (err) {
      setSaveNote({ error: true, text: `Couldn't save: ${err.message}` });
      return false;
    } finally {
      savingNow.current = false;
      setSaving(false);
    }
  };
  const applyOptimization = () =>
    patch({
      meta_description: optimization.suggested_meta || editing.meta_description,
      keyword: optimization.suggested_keyword || editing.keyword,
    });

  const handlePublishAstro = async () => {
    setAstroPublishing(true);
    setPanelError("");
    try {
      if (!(await handleSave())) return;
      const result = await adminPost(
        `/admin/content/blog/${post.id}/publish-astro`,
        {},
      );
      patch({
        astro_status: "pr_open",
        astro_pr_number: result.pr_number,
        astro_branch_name: result.branch,
        astro_preview_url: result.preview_url,
        astro_publish_error: null,
      });
    } catch (err) {
      setPanelError(`Couldn't publish: ${err.message}`);
    } finally {
      setAstroPublishing(false);
    }
  };

  const handleMergeAstro = async () => {
    const removing = editing.astro_status === "unpublish_pending";
    if (!(await ask(
      removing
        ? "Merge the removal PR and take this post off wavespestcontrol.com?"
        : "Merge this PR and go live on wavespestcontrol.com?",
      { confirmLabel: removing ? "Remove post" : "Publish post" },
    ))) return;
    setAstroMerging(true);
    setPanelError("");
    const refused = removing ? "Couldn't remove" : "Couldn't publish";
    try {
      const result = await adminPost(
        `/admin/content/blog/${post.id}/merge-astro`,
        {},
      );
      if (result.error) {
        setPanelError(`${refused}: ${result.error}`);
      } else {
        // The server returns the row after the merge: a removal is back to
        // draft with its PR and live links cleared, a publish is merged.
        // Without the row, apply the known outcome of each kind of merge.
        const fallback = result.unpublished
          ? {
              status: "draft",
              astro_status: "draft",
              astro_pr_number: null,
              astro_branch_name: null,
              astro_preview_url: null,
              astro_live_url: null,
            }
          : {
              status: "published",
              astro_status: "merged",
              astro_live_url: result.live_url || editing.astro_live_url,
            };
        patch(result.post ? serverOwnedFields(result.post) : fallback);
      }
    } catch (err) {
      setPanelError(`${refused}: ${err.message}`);
    }
    setAstroMerging(false);
  };

  const handleRefreshAstro = async () => {
    setAstroRefreshing(true);
    setPanelError("");
    try {
      const result = await adminPost(
        `/admin/content/blog/${post.id}/refresh-astro`,
        {},
      );
      if (result.post) patch(serverOwnedFields(result.post));
    } catch (err) {
      setPanelError(`Couldn't refresh the publish status: ${err.message || "Request failed"}`);
    }
    setAstroRefreshing(false);
  };

  const handleUnpublishAstro = async () => {
    if (!(await ask(
      "Open a revert PR to take this post offline? After the PR merges, the post returns to draft and disappears from the live site.",
      { confirmLabel: "Open removal PR" },
    ))) return;
    setAstroUnpublishing(true);
    setPanelError("");
    try {
      const result = await adminPost(
        `/admin/content/blog/${post.id}/unpublish-astro`,
        {},
      );
      if (result.error) {
        setPanelError(`Couldn't unpublish: ${result.error}`);
      } else {
        patch({
          astro_status: "unpublish_pending",
          astro_pr_number: result.pr_number,
          astro_branch_name: result.branch,
          astro_preview_url: null,
        });
      }
    } catch (err) {
      setPanelError(`Couldn't unpublish: ${err.message}`);
    }
    setAstroUnpublishing(false);
  };

  const [sharing, setSharing] = useState(false);
  const handleShareSocial = async (force = false) => {
    setSharing(true);
    setSaveNote(null);
    try {
      const result = await adminPost(
        `/admin/content/blog/${post.id}/share-social`,
        force ? { force: true } : {},
      );
      const platforms = result.platforms || [];
      const successes = platforms.filter((p) => p.success).map((p) => p.platform).join(", ");
      const failures = platforms.filter((p) => p.error).map((p) => `${p.platform}: ${p.error}`).join("; ");
      setSaveNote({
        error: Boolean(failures),
        text: `Shared to: ${successes || "none"}${failures ? `. Failed: ${failures}` : ""}`,
      });
    } catch (err) {
      // Posts auto-share when they go live now — a plain click on an
      // already-shared post 409s; confirm before deliberately re-posting.
      if (!force && /already went out|alreadyShared/i.test(err.message || "")) {
        setSharing(false);
        if (await ask("This post was already shared to social. Share it again anyway?", { confirmLabel: "Share again" })) {
          await handleShareSocial(true);
        }
        return;
      }
      setSaveNote({ error: true, text: `Couldn't share: ${err.message}` });
    }
    setSharing(false);
  };

  return (
    <div className="grid gap-4">
      {dialog}
      <PostBasics post={editing} onChange={patch} />
      <PostByline
        post={editing}
        authors={authors}
        serviceAreas={serviceAreas}
        serviceAreaTags={serviceAreaTags}
        onChange={patch}
      />
      <PostContent post={editing} onChange={patch} />
      <PostSuggestions suggestions={optimization} onApply={applyOptimization} />
      {editing.content && (
        <PublishPanel
          post={editing}
          actionError={panelError}
          saving={saving}
          onPublish={handlePublishAstro}
          onMerge={handleMergeAstro}
          onRefresh={handleRefreshAstro}
          onUnpublish={handleUnpublishAstro}
          publishing={astroPublishing}
          merging={astroMerging}
          refreshing={astroRefreshing}
          unpublishing={astroUnpublishing}
        />
      )}
      <EditorActions
        status={editing.astro_status}
        sharing={sharing}
        saving={saving}
        note={saveNote}
        onSave={() => handleSave({ thenClose: true })}
        onShare={() => handleShareSocial()}
      />
    </div>
  );
}

// =========================================================================
// MAIN PAGE
// =========================================================================
const TABS = [
  { key: "posts", label: "Posts" },
  { key: "audit", label: "Audit", hiddenFromNav: true },
  { key: "autopilot", label: "Autopilot" },
];
const VISIBLE_TABS = TABS.filter((t) => !t.hiddenFromNav);

const AUTOPILOT_VIEWS = [
  { key: "content", label: "Content" },
  { key: "review", label: "Review" },
  { key: "links", label: "Links" },
  { key: "impact", label: "Impact" },
];
const AUTOPILOT_LOADING = (
  <p className="m-0 py-8 text-center text-14 text-ink-secondary">Loading autopilot...</p>
);

// Post lifecycle statuses are a sub-filter inside the Posts tab (was four
// separate top-level tabs: Published/Drafts/Queued/Ideas). Keys are the
// actual blog_posts.status values. Queued and Ideas only held
// manual-create rows, retired 2026-10-30 (new posts come from Autopilot).
const POST_STATUSES = [
  { key: "published", label: "Published" },
  { key: "draft", label: "Drafts" },
];

// Old links to the retired Queued / Ideas lists open Drafts.
const RETIRED_POST_STATUS = { queued: "draft", idea: "draft" };

// Legacy ?tab= keys (the pre-collapse top-level status tabs) → Posts sub-filter
// status. Lets old deep links / history entries resolve to the right list.
const LEGACY_POST_TAB = {
  published: "published",
  drafts: "draft",
  queued: "draft",
  ideas: "draft",
};

// The calendar is the same one Social › Posts shows, so an old ?tab=calendar link opens it there.
export default function BlogRoute() {
  const [searchParams] = useSearchParams();
  if (searchParams.get("tab") === "calendar" && !searchParams.get("post")) {
    return <Navigate to="/admin/social-media?tab=calendar" replace />;
  }
  return <BlogPage />;
}

function BlogPage() {
  // Tab lives in the URL (?tab=) so the retired /admin/content-engine and
  // /admin/content-registry routes can redirect straight to the right tab
  // and individual surfaces stay deep-linkable.
  const [searchParams, setSearchParams] = useSearchParams();
  const paramTab = searchParams.get("tab");
  // Back-compat: the old per-status top-level tabs are now sub-filters inside
  // Posts, so legacy deep links (?tab=drafts|queued|ideas|published) resolve to
  // the Posts tab with the matching status instead of silently opening Published.
  const legacyPostStatus = LEGACY_POST_TAB[paramTab];
  const tab = !legacyPostStatus && TABS.some((t) => t.key === paramTab) ? paramTab : "posts";

  // Posts sub-filter (Published/Drafts) is URL-backed via ?status=
  // so it survives refresh / bookmark / share. Legacy ?tab=drafts|queued|ideas|
  // published links still resolve (via legacyPostStatus) and stay stable on
  // reload — no normalization needed, since postStatus is derived, not stored.
  const paramStatus = searchParams.get("status");
  const postStatus = POST_STATUSES.some((s) => s.key === paramStatus)
    ? paramStatus
    : RETIRED_POST_STATUS[paramStatus] || legacyPostStatus || "published";
  const postId = searchParams.get("post");

  // Usage beacon for the leaf that actually RENDERS — legacy status deep
  // links (?tab=drafts) and unknown values resolve to Posts without
  // rewriting the URL (Codex #2961 r17). While Posts is active, the
  // resolved ?status= sub-filter IS the rendered leaf (Published / Drafts /
  // Queued / Ideas are distinct recurring workflows; reporting the constant
  // 'posts' deduped them all into one row — Codex #2961 r20), matching the
  // deepest-leaf convention of the other nested reporters. No
  // active-re-click guard on setTab: clicking Posts while on a legacy
  // status URL must still rewrite ?tab=, which a same-resolved-key guard
  // would suppress.
  useRenderedTabBeacon(
    "/admin/blog",
    postId ? "editor" : tab === "posts" ? postStatus : tab,
    [searchParams],
  );

  const [autopilotView, setAutopilotView] = useState("content");
  const setTab = (next) => {
    setAutopilotView("content");
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        params.set("tab", next);
        return params;
      },
      { replace: true },
    );
  };
  const location = useLocation();
  const navigate = useNavigate();
  const [selectedPost, setSelectedPost] = useState(null);
  // The list's search and page, by status. They live here because opening a post
  // takes the list off the screen, and coming back must not lose the place.
  const [listPlace, setListPlace] = useState({});
  const [postError, setPostError] = useState("");
  const [postRetry, setPostRetry] = useState(0);
  const openPost = (post) => {
    const params = new URLSearchParams(searchParams);
    if (post) {
      params.set("post", String(post.id));
      navigate(
        {
          pathname: location.pathname,
          search: params.toString(),
          hash: location.hash,
        },
        {
          state: { ...location.state, blogEditorOrigin: "list" },
        },
      );
      return;
    }
    if (location.state?.blogEditorOrigin === "list") {
      navigate(-1);
      return;
    }
    // Replacing the URL is no history step, so the unsaved-edits guard is asked here.
    if (!confirmLeaveIfGuarded()) return;
    params.delete("post");
    navigate(
      {
        pathname: location.pathname,
        search: params.toString(),
        hash: location.hash,
      },
      { replace: true },
    );
  };
  useEffect(() => {
    let active = true;
    setSelectedPost(null);
    setPostError("");
    if (postId) {
      adminFetch(`/admin/content/blog/${encodeURIComponent(postId)}`)
        .then((data) => {
          if (!active) return;
          if (!data.post) throw new Error("Post not found");
          setSelectedPost(data.post);
        })
        .catch((error) => {
          if (active) setPostError(error.message || "Request failed");
        });
    }
    return () => {
      active = false;
    };
  }, [postId, postRetry]);
  const setPostStatus = (status) =>
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        params.set("tab", "posts");
        params.set("status", status);
        return params;
      },
      { replace: true },
    );

  if (postId) {
    const ready = selectedPost && String(selectedPost.id).toLowerCase() === postId.toLowerCase();
    return (
      <>
        <AdminCommandHeader
          title="Content editor"
          icon={Newspaper}
          action={{ label: "Back", variant: "ghost", onClick: () => openPost(null) }}
        />
        {ready && !postError ? (
          <PostEditor key={postId} post={selectedPost} onClose={() => openPost(null)} />
        ) : (
          <PostPending
            error={postError}
            onRetry={() => setPostRetry((value) => value + 1)}
          />
        )}
      </>
    );
  }

  const subsections = {
    posts: {
      secondarySections: POST_STATUSES,
      secondaryActiveKey: postStatus,
      onSecondaryChange: setPostStatus,
      secondaryAriaLabel: "Post status",
    },
    autopilot: {
      secondarySections: AUTOPILOT_VIEWS,
      secondaryActiveKey: autopilotView,
      onSecondaryChange: setAutopilotView,
      secondaryAriaLabel: "Autopilot view",
    },
  }[tab];

  return (
    <>
      <AdminCommandHeader
        title="Blog"
        icon={Newspaper}
        sections={VISIBLE_TABS}
        activeKey={tab}
        onSectionChange={setTab}
        ariaLabel="Blog section"
        navGridClassName="grid-cols-2"
        {...subsections}
      />
      {tab === "audit" ? (
        <PostAudit />
      ) : tab === "autopilot" ? (
        <Suspense fallback={AUTOPILOT_LOADING}>
          <AutonomousContentReviewPage view={autopilotView} />
        </Suspense>
      ) : (
        <PostList
          key={postStatus}
          status={postStatus}
          onSelectPost={openPost}
          place={listPlace[postStatus]}
          onPlace={(next) => setListPlace((all) => ({ ...all, [postStatus]: next }))}
        />
      )}
    </>
  );
}
