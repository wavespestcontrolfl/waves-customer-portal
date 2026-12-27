// admin-ui-standard: v1
import React, { useCallback, useEffect, useRef, useState } from "react";
import { SourceLabel } from "../../../components/admin/brandMarks";
import { ActionFeedback, Button, Card, CloseButton, useConfirmDialog } from "../../../components/ui";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";
import { etParts, formatETDateTime } from "../../../lib/timezone";
import { adminFetch } from "../../../utils/admin-fetch";
import { FixDialog, NewPostDialog } from "./PostDialogs";
import { missedLabel, platformLabel } from "./labels";

function dayOf(at, time = {}) {
  const thisYear = etParts(new Date(at)).year === etParts().year;
  return formatETDateTime(at, { weekday: "short", month: "short", day: "numeric", ...(thisYear ? {} : { year: "numeric" }), ...time });
}
// A time that has come goes out with the next run, unless posting is paused or off.
const whenNext = ({ at }, posting) => (posting && new Date(at) <= new Date() ? "Within 15 minutes" : dayOf(at, { hour: "numeric", minute: "2-digit" }));

function PostRow({ post, when, wrong, children }) {
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-16 font-medium text-ink-primary [overflow-wrap:anywhere]">{post.title || "Untitled"}</span>
        {wrong && <span className="mt-1 block text-14 text-alert-fg [overflow-wrap:anywhere]">{wrong}</span>}
        <span className="mt-1 block text-14 text-ink-secondary">{when}</span>
        <span className="mt-1 flex flex-wrap gap-x-3 text-14 text-ink-secondary">
          {post.sites.map((site) => <SourceLabel key={site} kind={site}>{platformLabel(site)}</SourceLabel>)}
        </span>
      </span>
      {children}
    </li>
  );
}

function Block({ title, posts, render }) {
  if (!posts.length) return null;
  return (
    <section className="grid grid-cols-1 gap-2">
      <h2 className="m-0 text-18 font-medium text-ink-primary">{title}</h2>
      <Card className="overflow-hidden"><ul className="m-0 list-none divide-x-0 divide-y divide-solid divide-zinc-200 p-0">{posts.map(render)}</ul></Card>
    </section>
  );
}

function NoList({ loading, empty }) {
  if (!loading && !empty) return null;
  return <p role="status" className="m-0 py-8 text-center text-14 text-ink-secondary">{loading ? "Loading posts..." : "No posts yet"}</p>;
}

const without = (posts, others) => posts.filter(({ id }) => !others.some((post) => post.id === id));

function usePosts() {
  const [list, setList] = useState(null);
  const [failed, setFailed] = useState("");
  // Every posted row read so far: a refresh puts new ones on top and keeps the rest,
  // so the count stays the place where Load goes on.
  const [posted, setPosted] = useState([]);
  const [more, setMore] = useState(null);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const fresh = await adminFetch("/admin/social-media/posts");
      if (mine !== latest.current) return;
      setList(fresh);
      setPosted((was) => [...fresh.posted, ...without(was, fresh.posted)]);
      setFailed("");
    } catch {
      if (mine === latest.current) setFailed("Posts did not load.");
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  useVisiblePageRefresh(load, { intervalMs: 120_000 });
  const loadOlder = async () => {
    const page = await adminFetch(`/admin/social-media/posts?offset=${posted.length}`);
    setPosted((was) => [...was, ...without(page.posted, was)]);
    setMore(page.more);
  };
  return { list, notPosted: list?.notPosted || [], next: list?.next || [], failed, load, posted, more: more ?? list?.more, loadOlder };
}

export default function SocialPosts({ sites, posting, writing, onWritingDone }) {
  const { list, notPosted, next, failed, load, posted, more, loadOlder } = usePosts();
  const [fixing, setFixing] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [confirm, confirmDialog] = useConfirmDialog();
  const run = async (id, work) => {
    setBusy(id);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError(failure.message || "That did not go through.");
    }
    setBusy("");
  };
  // The list is read again after a press, also when it failed: the scheduler may have been first.
  const takeOff = async (post, question, path, method) => {
    if (!await confirm(post.title, { title: question, confirmLabel: method === "DELETE" ? "Unschedule" : "Remove" })) return;
    await run(post.id, () => adminFetch(path, { method }).finally(load));
  };
  const saved = () => { setFixing(null); onWritingDone(); load(); };
  return (
    <div className="grid grid-cols-1 gap-6">
      {failed && <ActionFeedback error onRetry={load}>{failed}</ActionFeedback>}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      <NoList loading={!list && !failed} empty={list && notPosted.length + next.length + posted.length === 0} />
      <Block title="Not posted" posts={notPosted} render={(post) => (
        <PostRow key={post.id} post={post} wrong={post.reasons.join(". ")} when={dayOf(post.at)}>
          {post.canFix && (
            <span className="flex shrink-0 items-center gap-1">
              {Object.keys(post.captions).length > 0 && <Button disabled={Boolean(busy)} onClick={() => setFixing(post)}>Fix</Button>}
              <CloseButton label={`Remove ${post.title}`} disabled={Boolean(busy)} onClick={() => takeOff(post, "Leave it unposted?", `/admin/social-media/posts/${post.id}/dismiss`, "POST")} />
            </span>
          )}
        </PostRow>
      )} />
      <Block title="Next" posts={next} render={(post) => (
        <PostRow key={post.id} post={post} when={post.sending ? "Posting now" : whenNext(post, posting)}>
          {!post.sending && <Button variant="ghost" className="shrink-0" disabled={Boolean(busy)} onClick={() => takeOff(post, "Unschedule this post?", `/admin/content/schedule/${post.id}`, "DELETE")}>Unschedule</Button>}
        </PostRow>
      )} />
      <Block title="Posted" posts={posted} render={(post) => (
        <PostRow key={post.id} post={post} when={dayOf(post.at)}
          wrong={post.failedSites.length > 0 && `Not on ${post.failedSites.map((site) => missedLabel(site, post.failedPlaces)).join(" or ")}: ${post.reasons.join(". ")}`} />
      )} />
      {more && <Button className="justify-self-center" loading={busy === "older"} disabled={Boolean(busy)} onClick={() => run("older", loadOlder)}>Load</Button>}
      {fixing && <FixDialog post={fixing} onClose={() => setFixing(null)} onSaved={saved} />}
      {writing && <NewPostDialog sites={sites} onClose={onWritingDone} onSaved={saved} />}
      {confirmDialog}
    </div>
  );
}
