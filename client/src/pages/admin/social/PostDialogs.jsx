// admin-ui-standard: v1
import React, { useState } from "react";
import BoxWithTools from "../../../components/admin/BoxWithTools";
import { SourceLabel } from "../../../components/admin/brandMarks";
import DictationButton from "../../../components/tech/DictationButton";
import {
  ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Textarea, useConfirmDialog,
} from "../../../components/ui";
import { addETDays, etDateString } from "../../../lib/timezone";
import { adminFetch } from "../../../utils/admin-fetch";
import PickSites from "./PickSites";
import { missedLabel, platformLabel } from "./labels";

const send = (path, body) => adminFetch(path, { method: "POST", body: JSON.stringify(body) });
// + Post goes to all four Google profiles.
const copyLabel = (site) => platformLabel(site, { gbp: "Google Business (all 4 locations)" });
const only = (sites, captions) => Object.fromEntries(sites.map((site) => [site, captions[site] || ""]));

function WordsBox({ label, value, onChange, rows = 4, children }) {
  return (
    <div>
      <div className="mb-1 text-14 font-medium text-ink-primary">{children || label}</div>
      <BoxWithTools value={value} tools={(
        <DictationButton title={`Dictate ${label}`} size={38} onAppend={(words) => onChange(value.trim() ? `${value.trimEnd()} ${words}` : words)} />
      )}>
        <Textarea data-own-mic="true" aria-label={label} rows={rows} value={value} onChange={(event) => onChange(event.target.value)} />
      </BoxWithTools>
    </div>
  );
}

function useWhen() {
  const [date, setDate] = useState(() => etDateString(addETDays(new Date(), 1)));
  const [time, setTime] = useState("09:15");
  const fields = (
    <div className="grid grid-cols-2 gap-3">
      <Field label="Date"><Input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></Field>
      <Field label="Time"><Input type="time" value={time} onChange={(event) => setTime(event.target.value)} /></Field>
    </div>
  );
  return { at: date && time ? `${date}T${time}` : "", fields };
}

// One press at a time; a failure stays on the open dialog with the words still in it.
function usePress() {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const press = async (name, work) => {
    setBusy(name);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError(failure.message || "That did not go through.");
    } finally {
      setBusy("");
    }
  };
  return { busy, error, press };
}

function PostDialog({ title, changed, busy, onClose, footer, children }) {
  const [confirm, confirmDialog] = useConfirmDialog();
  const close = async () => {
    if (busy) return;
    if (!changed || await confirm("What you wrote is not saved.", { title: "Leave this post?", confirmLabel: "Leave" })) onClose();
  };
  return (
    <Dialog open onClose={close} layer={250}>
      <DialogHeader onClose={close}><DialogTitle>{title}</DialogTitle></DialogHeader>
      <DialogBody>
        {/* What is on its way is what is on the screen: nothing changes until it is back. */}
        <fieldset disabled={Boolean(busy)} className="m-0 min-w-0 space-y-4 border-0 p-0">{children}</fieldset>
      </DialogBody>
      <DialogFooter>{footer}</DialogFooter>
      {confirmDialog}
    </Dialog>
  );
}

const PostButtons = ({ busy, blocked, at, onSchedule, onPost }) => (
  <>
    <Button loading={busy === "schedule"} disabled={Boolean(busy) || blocked || !at} onClick={onSchedule}>Schedule</Button>
    <Button loading={busy === "post"} disabled={Boolean(busy) || blocked} onClick={onPost}>Post</Button>
  </>
);

/** A post that did not go out: its reason, its words, and a new time. Its picture or video stays with it. */
export function FixDialog({ post, onClose, onSaved }) {
  const own = Object.keys(post.captions);
  const [captions, setCaptions] = useState(post.captions);
  const [picked, setPicked] = useState(own);
  const { at, fields } = useWhen();
  const { busy, error, press } = usePress();
  // The same words everywhere are one box, not one box for each site.
  const shared = new Set(Object.values(post.captions)).size === 1;
  const sites = own.filter((site) => picked.includes(site));
  const fix = (scheduledFor) => async () => {
    await send(`/admin/social-media/posts/${post.id}/fix`, { captions: only(sites, captions), ...(scheduledFor ? { scheduledFor } : {}) });
    onSaved();
  };
  return (
    <PostDialog title="Fix post" busy={busy} onClose={onClose} changed={JSON.stringify(captions) !== JSON.stringify(post.captions)} footer={(
      <PostButtons busy={busy} at={at} blocked={!sites.length || sites.some((site) => !captions[site].trim())} onSchedule={() => press("schedule", fix(at))} onPost={() => press("post", fix())} />
    )}>
      <ActionFeedback error>{post.reasons.join(". ")}</ActionFeedback>
      {shared
        ? <WordsBox label="Caption" rows={7} value={captions[own[0]]} onChange={(words) => setCaptions(Object.fromEntries(own.map((site) => [site, words])))} />
        : sites.map((site) => (
          <WordsBox key={site} label={`${platformLabel(site)} caption`} rows={5} value={captions[site]} onChange={(words) => setCaptions((was) => ({ ...was, [site]: words }))}>
            <SourceLabel kind={site}>{platformLabel(site)}</SourceLabel>
          </WordsBox>
        ))}
      <PickSites sites={own} picked={picked} onChange={setPicked} />
      {fields}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </PostDialog>
  );
}

// What each site said, once Post was pressed. Nothing said = nothing tried.
function unposted(sites, { platforms = [] }) {
  const whole = platforms.find(({ platform }) => platform === "all");
  return sites.map((site) => {
    const said = platforms.filter(({ platform }) => platform === site);
    const no = said.find(({ success }) => !success);
    if (said.length && !no) return null;
    const posted = said.some(({ success }) => success);
    const places = posted ? said.filter(({ success, location }) => !success && location).map(({ location }) => location) : [];
    return { site, places, posted, why: no?.error || no?.skipped || whole?.skipped || "did not post" };
  }).filter(Boolean);
}

/** About, Link and Sites, then the words AI wrote for each site, ready to change. */
export function NewPostDialog({ sites: allSites, onClose, onSaved }) {
  const [about, setAbout] = useState("");
  const [link, setLink] = useState("");
  const [picked, setPicked] = useState(allSites);
  const [captions, setCaptions] = useState(null);
  const { at, fields } = useWhen();
  const { busy, error, press } = usePress();
  const sites = allSites.filter((site) => picked.includes(site));
  const facts = { title: about.trim().slice(0, 500), description: about.trim(), link: link.trim() };
  const write = async () => {
    setCaptions(await send("/admin/social-media/preview", facts));
    // Words dictated in the meantime would send these captions with another subject.
    setAbout(facts.description);
    setLink(facts.link);
  };
  const schedule = async () => {
    await send("/admin/content/schedule-social", { ...facts, platforms: sites, scheduledFor: at, customContent: only(sites, captions) });
    onSaved();
  };
  const post = async () => {
    const left = unposted(sites, await send("/admin/social-media/publish", { ...facts, channels: sites, customContent: only(sites, captions) }));
    if (!left.length) return onSaved();
    // Only a site with nothing up yet stays picked, so Post again never doubles one.
    setPicked(left.filter(({ posted }) => !posted).map(({ site }) => site));
    throw new Error(left.map(({ site, places, why }) => `${missedLabel(site, places)}: ${why}`).join(". "));
  };
  const blocked = !sites.length || sites.some((site) => !(captions?.[site] || "").trim());
  return (
    <PostDialog title="Post" busy={busy} changed={Boolean(about.trim() || link.trim())} onClose={onClose} footer={captions
      ? <PostButtons busy={busy} at={at} blocked={blocked} onSchedule={() => press("schedule", schedule)} onPost={() => press("post", post)} />
      : <Button loading={busy === "write"} disabled={!about.trim() || !sites.length} onClick={() => press("write", write)}>Write</Button>}>
      {!captions && (
        <>
          <WordsBox label="About" rows={3} value={about} onChange={setAbout} />
          <Field label="Link"><Input type="url" inputMode="url" value={link} onChange={(event) => setLink(event.target.value)} /></Field>
        </>
      )}
      <PickSites sites={allSites} picked={picked} onChange={setPicked} />
      {captions && sites.map((site) => (
        <WordsBox key={site} label={`${platformLabel(site)} caption`} value={captions[site] || ""} onChange={(words) => setCaptions((was) => ({ ...was, [site]: words }))}>
          <SourceLabel kind={site}>{copyLabel(site)}</SourceLabel>
        </WordsBox>
      ))}
      {captions && fields}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </PostDialog>
  );
}
