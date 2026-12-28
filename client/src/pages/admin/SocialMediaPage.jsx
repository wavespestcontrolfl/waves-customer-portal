// admin-ui-standard: v1
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Plus, Share2 } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { ActionFeedback, UiSurface } from "../../components/ui";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { adminFetch } from "../../utils/admin-fetch";
import SocialAnalytics from "./social/SocialAnalytics";
import SocialPosts from "./social/SocialPosts";
import SocialVideos from "./social/SocialVideos";
import { FailureAlert, PostingState } from "./social/SocialStatus";

const TABS = [{ key: "posts", label: "Posts" }, { key: "dashboard", label: "Dashboard" }];
// Old links: Analytics is the Dashboard; every other old section is Posts.
const DASHBOARD_KEYS = ["dashboard", "analytics"];

function useSocialState() {
  const [state, setState] = useState({ status: null, alert: null, error: "" });
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    const [status, alerts] = await Promise.allSettled([adminFetch("/admin/social-media/status"), adminFetch("/admin/social-media/alerts")]);
    if (mine !== latest.current) return;
    setState((was) => ({
      status: status.value || was.status,
      alert: alerts.value ? alerts.value.active && alerts.value.alert : was.alert,
      error: status.reason || alerts.reason ? "Posting status did not load." : "",
    }));
  }, []);
  useEffect(() => { load(); }, [load]);
  useVisiblePageRefresh(load, { intervalMs: 120_000 });
  return { ...state, load };
}

function sitesOn({ platforms = {} }) {
  const ready = ({ enabled, configured, connected = true } = {}) => enabled && configured && connected;
  return ["gbp", "facebook", "instagram", "linkedin"].filter((site) => ready(platforms[site]));
}

export default function SocialMediaPage() {
  const [params, setParams] = useSearchParams();
  const tab = DASHBOARD_KEYS.includes(params.get("tab")) ? "dashboard" : "posts";
  const { status, alert, error, load } = useSocialState();
  const [writing, setWriting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const automation = status?.automation;
  const sites = status ? sitesOn(status) : [];
  const change = async (path, options) => {
    setBusy(true);
    setFailed("");
    try {
      await adminFetch(path, options);
      await load();
    } catch (failure) {
      setFailed(failure.message);
    } finally {
      setBusy(false);
    }
  };
  const openTab = (key) => setParams((was) => { const next = new URLSearchParams(was); next.set("tab", key); return next; });
  const actions = tab === "posts" && automation?.enabled ? [
    { key: "post", label: "Post", icon: Plus, onClick: () => setWriting(true), disabled: automation.paused || !sites.length },
    {
      key: "pause", label: automation.paused ? "Resume" : "Pause", disabled: busy,
      onClick: () => change("/admin/social-media/pause", { method: "POST", body: JSON.stringify({ paused: !automation.paused }) }),
    },
  ] : [];
  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px] text-ui-body text-ink-primary">
      <AdminCommandHeader title="Social media" swipe icon={Share2} actions={actions} sections={TABS} activeKey={tab} onSectionChange={openTab} ariaLabel="Social media section" navGridClassName="grid-cols-2" variant="workspace" />
      {error && <ActionFeedback error onRetry={load} className="mb-4">{error}</ActionFeedback>}
      {failed && <ActionFeedback error className="mb-4">{failed}</ActionFeedback>}
      <PostingState automation={automation} />
      <FailureAlert alert={alert} busy={busy} onDismiss={() => change("/admin/social-media/alerts", { method: "DELETE" })} />
      {tab === "posts" ? (
        <>
          <SocialVideos />
          <SocialPosts sites={sites} posting={Boolean(automation?.enabled && automation.scheduledPosts && !automation.paused)} writing={writing} onWritingDone={() => setWriting(false)} />
        </>
      ) : <SocialAnalytics />}
    </UiSurface>
  );
}
