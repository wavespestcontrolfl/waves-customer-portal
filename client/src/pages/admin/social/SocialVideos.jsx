// admin-ui-standard: v1
//
// Social videos waiting for the office (GATE_SOCIAL_VIDEOS; off, the list answers 404 and nothing shows). A video
// leaves the page once it is posted or rejected.
import React, { useCallback, useEffect, useState } from "react";
import BoxWithTools from "../../../components/admin/BoxWithTools";
import { SourceLabel } from "../../../components/admin/brandMarks";
import { swipeHold } from "../../../components/admin/PageSwipe";
import DictationButton from "../../../components/tech/DictationButton";
import { ActionFeedback, Button, Card, Textarea, useConfirmDialog } from "../../../components/ui";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";
import { adminFetch } from "../../../lib/adminFetch";
import { platformLabel } from "./labels";

const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const problemWords = ({ text, at }) => (Number.isFinite(at) ? `${text} at ${clock(at)}` : text);
const names = (posts) => posts.map((post) => platformLabel(post.platform)).join(" and ");

async function send(path, body) {
  const reply = await adminFetch(`/admin/social-videos${path}`, { method: "POST", body: body || {} });
  if (reply.ok) return;
  const { error } = await reply.json().catch(() => ({}));
  throw new Error((reply.status < 500 && error) || "That did not go through.");
}

function useSocialVideos() {
  const [list, setList] = useState({ videos: [], platforms: [] });
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try {
      const reply = await adminFetch("/admin/social-videos");
      const off = reply.status === 404;
      if (!reply.ok && !off) throw new Error(`HTTP ${reply.status}`);
      setList(off ? { videos: [], platforms: [] } : await reply.json());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  const moving = list.videos.some((video) => ["queued", "editing"].includes(video.status) || video.posts.some((post) => post.status === "posting"));
  useVisiblePageRefresh(load, { intervalMs: moving ? 10_000 : 120_000 });
  return { ...list, failed, load };
}

// One press at a time on a card. The list is read again after it, also when it failed: another person may have been first.
function usePress(video, load) {
  const [state, setState] = useState({ busy: "", error: "", presses: 0 });
  const [confirm, confirmDialog] = useConfirmDialog();
  const press = async (action, body) => {
    setState((was) => ({ ...was, busy: action, error: "" }));
    let error = "";
    try {
      await send(`/${video.id}/${action}`, body);
    } catch (err) {
      error = err.message;
    }
    await load();
    setState((was) => ({ busy: "", error, presses: was.presses + 1 }));
  };
  const button = (action, label, props = {}, body) => (
    <Button {...props} loading={state.busy === action} disabled={Boolean(state.busy) || props.disabled} onClick={() => press(action, body)}>{label}</Button>
  );
  const askReject = async () => {
    const question = video.status === "posting" ? "It will not be posted anywhere else." : "It will not be posted.";
    if (await confirm(question, { title: "Reject this video?", confirmLabel: "Reject" })) await press("reject");
  };
  const reject = (
    <>
      <Button variant="ghost" loading={state.busy === "reject"} disabled={Boolean(state.busy)} onClick={askReject}>Reject</Button>
      {confirmDialog}
    </>
  );
  return { button, reject, error: state.error, presses: state.presses };
}

function PickSites({ platforms, picked, onChange }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))] gap-2" role="group" aria-label="Post to">
      {platforms.map((site) => (
        <Button key={site} aria-pressed={picked.includes(site)} className="!px-2"
          onClick={() => onChange(picked.includes(site) ? picked.filter((one) => one !== site) : [...picked, site])}>
          <SourceLabel kind={site}>{platformLabel(site)}</SourceLabel>
        </Button>
      ))}
    </div>
  );
}

function ReadyVideo({ video, platforms, load }) {
  const [caption, setCaption] = useState(video.caption || "");
  const [left, setLeft] = useState([]);
  const { button, reject, error } = usePress(video, load);
  const picked = platforms.filter((site) => !left.includes(site));
  return (
    <>
      <video controls playsInline preload="none" src={video.video} poster={video.poster} aria-label="Video" className="mx-auto aspect-[9/16] w-full max-w-[280px] rounded-md object-cover md:mx-0" />
      <div {...swipeHold(caption !== (video.caption || ""))} className="flex min-w-0 flex-1 flex-col gap-3">
        <BoxWithTools value={caption} tools={(
          <DictationButton title="Dictate caption" size={38} onAppend={(words) => setCaption((prev) => (prev.trim() ? `${prev.trimEnd()} ${words}` : words))} />
        )}>
          <Textarea data-swipe-free data-own-mic="true" aria-label="Caption" rows={7} value={caption} onChange={(e) => setCaption(e.target.value)} />
        </BoxWithTools>
        {platforms.length
          ? <PickSites platforms={platforms} picked={picked} onChange={(next) => setLeft(platforms.filter((site) => !next.includes(site)))} />
          : <div className="text-alert-fg">Posting is off</div>}
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        <div className="flex gap-2">
          {button("post", "Post", { variant: "primary", disabled: !picked.length || !caption.trim() }, { platforms: picked, caption })}
          {reject}
        </div>
      </div>
    </>
  );
}

// What a video that cannot be posted yet says, and its way on.
function stateOf(video) {
  const having = (status) => video.posts.filter((post) => post.status === status);
  if (having("posting").length) return { doing: `Posting to ${names(having("posting"))}` };
  if (video.status === "posting") {
    const [no, unsure] = [having("failed"), having("unsure")];
    return {
      wrong: [no.length && `${names(no)} did not post`, unsure.length && `May already be on ${names(unsure)}. Look there before Retry.`].filter(Boolean),
      again: [...no, ...unsure].map((post) => post.platform),
      sure: no.map((post) => post.platform),
    };
  }
  if (["queued", "editing"].includes(video.status)) return { doing: "Blurring" };
  const wrong = video.problems.map(problemWords);
  if (video.status === "failed") return { wrong, action: ["retry", "Retry"] };
  return { wrong, action: video.problems.some((problem) => problem.box) && ["blur", "Blur"] };
}

// Posts again to the sites that said no. One that may have the video is off until someone who looked there turns it on.
function PostAgain({ video, again, sure, button, reject }) {
  const [picked, setPicked] = useState(sure);
  const sites = again.filter((site) => picked.includes(site));
  return (
    <>
      {again.length > sure.length && <PickSites platforms={again} picked={sites} onChange={setPicked} />}
      <div className="flex gap-2">
        {button("post", "Retry", { variant: "primary", disabled: !sites.length }, { platforms: sites, caption: video.caption })}
        {reject}
      </div>
    </>
  );
}

function WaitingVideo({ video, load }) {
  const { button, reject, error, presses } = usePress(video, load);
  const { doing, wrong = [], action, again, sure } = stateOf(video);
  return (
    <>
      {video.poster && <img src={video.poster} alt="" className="aspect-[9/16] w-24 shrink-0 rounded-md object-cover" />}
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {doing && <div role="status">{doing}</div>}
        {wrong.length > 0 && <ul className="m-0 list-none p-0 text-alert-fg">{wrong.map((words, i) => <li key={i}>{words}</li>)}</ul>}
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        {again && <PostAgain key={`${presses} ${again} ${sure}`} video={video} again={again} sure={sure} button={button} reject={reject} />}
        {!doing && !again && (
          <div className="flex gap-2">
            {action && button(action[0], action[1], { variant: "primary" }, action[2])}
            {reject}
          </div>
        )}
      </div>
    </>
  );
}

export default function SocialVideos() {
  const { videos, platforms, failed, load } = useSocialVideos();
  return (
    <>
      {failed && <ActionFeedback error onRetry={load} className="mb-4">Videos did not load.</ActionFeedback>}
      {videos.map((video) => {
        const ready = video.status === "ready";
        return (
          <Card key={video.id} role="group" aria-label={`Video from ${video.technician || "a visit"}`} className="mb-4 p-4 text-14">
            <h2 className="mb-3 mt-0 text-16 font-medium text-ink-primary">{video.technician || "Video"}</h2>
            <div className={ready ? "flex flex-col gap-4 md:flex-row" : "flex gap-4"}>
              {ready ? <ReadyVideo video={video} platforms={platforms} load={load} /> : <WaitingVideo video={video} load={load} />}
            </div>
          </Card>
        );
      })}
    </>
  );
}
