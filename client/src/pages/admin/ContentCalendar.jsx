// admin-ui-standard: v1
import { useState, useEffect, useCallback, useRef } from "react";
import { etDateString } from "../../lib/timezone";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { ActionFeedback, Button, Card, Checkbox, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select, UiSurface, useConfirmDialog } from "../../components/ui";
import ActionSlider from "../../components/admin/ActionSlider";
import { MobileActionScope, MobileCreateAction } from "../../components/admin/AdminMobileActionSlot";
import { platformLabel, words } from "./social/labels";
const API_BASE = import.meta.env.VITE_API_URL || "/api";
function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async r => {
    if (r.ok) return r.json();
    const body = await Promise.resolve().then(() => r.json()).catch(() => ({}));
    throw new Error(body?.error || `HTTP ${r.status}`);
  });
}
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const TYPE_LABELS = { blog: "Blog", social: "Social" };
// A scheduled blog opens its preview PR at the set time and goes live after
// an admin approves it, so its publish_status reads as these steps (BLOG-02).
const BLOG_STATUS_LABELS = {
  pending: "Scheduled",
  publishing: "Opening preview",
  pending_review: "Awaiting approval",
  published: "Published",
  failed: "Failed",
};
// pending_review on a live post means its scheduled social share is next.
const statusLabel = item => {
  if (item.type !== "blog") return item.status === "pending" ? "Scheduled" : words(item.status);
  if (item.status === "pending_review" && item.astroStatus === "live") return "Live, sharing to social";
  return BLOG_STATUS_LABELS[item.status] || words(item.status);
};
// A run that failed and a social post its check rejected both read red.
const FAILED = new Set(["failed", "compliance_rejected"]);
// A schedule the run has not started, or one it parked as failed, can be withdrawn.
const UNSCHEDULABLE = new Set(["pending", "failed"]);
// A social post can be withdrawn only while it waits for its time.
// Social: the states the scheduler still picks up (nothing has posted yet).
const canUnschedule = item => item.type === "blog" ? UNSCHEDULABLE.has(item.status) : item.type === "social" && ["pending", "dry_run"].includes(item.status);
// Calendar -> Schedule social: a saved Social Studio draft posts its own row at
// the chosen time; with none picked, a typed title makes a new post (SOC-01).
const scheduleSavedDraft = (postId, scheduledFor) => adminFetch("/admin/content/schedule-social", {
  method: "POST",
  body: JSON.stringify({ postId, scheduledFor }),
});
const platformNames = keys => (keys || []).map(key => platformLabel(key)).join(", ");
const draftOptionLabel = draft => `${draft.title}${draft.channels?.length ? ` (${platformNames(draft.channels)})` : ""}`;
function SocialTarget({ form, setForm, drafts, loading, error }) {
  return (
    <>
      <Field label="Saved draft" error={error ? `Couldn't load saved drafts: ${error}` : undefined}>
        <Select value={form.socialPostId} onChange={e => setForm(prev => ({ ...prev, socialPostId: e.target.value }))}>
          <option value="">{loading ? "Loading saved drafts..." : "New post"}</option>
          {drafts.map(draft => <option key={draft.id} value={draft.id}>{draftOptionLabel(draft)}</option>)}
        </Select>
      </Field>
      {!form.socialPostId && <Field label="Title"><Input value={form.title} onChange={e => setForm(prev => ({ ...prev, title: e.target.value }))} /></Field>}
    </>
  );
}
// The scheduled run skips drafts with a PR, a failed publish or no body, so
// the picker offers only drafts it can publish (BLOG-03).
const schedulableDraft = post => Boolean(post.content) && !post.astro_pr_number && !post.astro_branch_name && (!post.astro_status || post.astro_status === "draft") && post.publish_status !== "publishing";
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
function calendarDateKey(value) {
  if (!value) return "";
  const text = String(value);
  if (DATE_ONLY.test(text)) return text;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? "" : etDateString(parsed);
}
// A tapped day answers on screen: its panel sits under the grid, often below the fold.
function DayReveal({ children }) {
  const ref = useRef(null);
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: "nearest" });
  }, []);
  return <div ref={ref} className="scroll-my-24">{children}</div>;
}
export default function ContentCalendar() {
  const [month, setMonth] = useState(() => {
    const d = new Date();
    return {
      year: d.getFullYear(),
      month: d.getMonth()
    };
  });
  const [items, setItems] = useState([]);
  const [selectedDay, setSelectedDay] = useState(null);
  const [showSchedule, setShowSchedule] = useState(false);
  // A scheduling POST is a write: Escape and backdrop clicks must not unmount
  // the form while it is in flight, which would leave the result ambiguous.
  const [scheduling, setScheduling] = useState(false);
  const [scheduleForm, setScheduleForm] = useState({
    type: "blog",
    blogPostId: "",
    socialPostId: "",
    title: "",
    date: "",
    time: "09:00",
    autoShare: true
  });
  const [socialDrafts, setSocialDrafts] = useState([]);
  const [socialDraftError, setSocialDraftError] = useState("");
  const [loadingSocialDrafts, setLoadingSocialDrafts] = useState(false);
  const [draftPosts, setDraftPosts] = useState([]);
  const [hiddenDrafts, setHiddenDrafts] = useState(0);
  const [draftError, setDraftError] = useState("");
  const [loadingDrafts, setLoadingDrafts] = useState(false);
  const [unscheduling, setUnscheduling] = useState(null);
  // The answer to Schedule or Unschedule, shown beside the day it belongs to.
  const [note, setNote] = useState(null);
  const [formError, setFormError] = useState("");
  const [confirm, confirmDialog] = useConfirmDialog();
  const [loadError, setLoadError] = useState("");
  const loadGen = useRef(0);
  const loadCalendar = useCallback(async () => {
    // Only the newest month request may commit: a slow earlier month must not
    // replace the events of the month now on screen.
    const gen = ++loadGen.current;
    setLoadError("");
    const start = etDateString(new Date(month.year, month.month, 1, 12));
    const end = etDateString(new Date(month.year, month.month + 1, 0, 12));
    try {
      const data = await adminFetch(
        `/admin/content/calendar?start=${start}&end=${end}`,
      );
      if (gen !== loadGen.current) return;
      setItems(data.calendar || data.items || []);
    } catch (e) {
      if (gen !== loadGen.current) return;
      setItems([]);
      setLoadError(e.message);
    }
  }, [month]);
  useEffect(() => {
    loadCalendar();
  }, [loadCalendar]);
  useEffect(() => {
    if (!showSchedule || scheduleForm.type !== "blog") return;
    setLoadingDrafts(true);
    setDraftError("");
    adminFetch(
      "/admin/content/blog?status=draft&limit=100&sort=updated_at&order=desc",
    ).then(data => {
      const drafts = data.posts || [];
      const eligible = drafts.filter(schedulableDraft);
      setDraftPosts(eligible);
      setHiddenDrafts(drafts.length - eligible.length);
    }).catch(e => {
      setDraftPosts([]);
      setHiddenDrafts(0);
      setDraftError(e.message);
    }).finally(() => setLoadingDrafts(false));
  }, [showSchedule, scheduleForm.type]);
  useEffect(() => {
    if (!showSchedule || scheduleForm.type !== "social") return;
    setLoadingSocialDrafts(true);
    setSocialDraftError("");
    adminFetch("/admin/content/social-drafts").then(data => {
      setSocialDrafts(data.drafts || []);
    }).catch(e => {
      setSocialDrafts([]);
      setSocialDraftError(e.message);
    }).finally(() => setLoadingSocialDrafts(false));
  }, [showSchedule, scheduleForm.type]);
  // An answer belongs to the day it was given on, so it goes when the day changes.
  const pickDay = day => {
    setNote(null);
    setSelectedDay(day);
  };
  const shiftMonth = dir => {
    // A selected day belongs to the month it was picked in (Oct 31 does not
    // exist in November), so a month change clears it.
    pickDay(null);
    setMonth(prev => {
      const next = new Date(prev.year, prev.month + dir, 1);
      return { year: next.getFullYear(), month: next.getMonth() };
    });
  };

  // Build calendar grid
  const firstDay = new Date(month.year, month.month, 1).getDay();
  const daysInMonth = new Date(month.year, month.month + 1, 0).getDate();
  const weeks = [];
  let week = new Array(firstDay).fill(null);
  for (let d = 1; d <= daysInMonth; d++) {
    week.push(d);
    if (week.length === 7) {
      weeks.push(week);
      week = [];
    }
  }
  if (week.length > 0) {
    while (week.length < 7) week.push(null);
    weeks.push(week);
  }
  const getItemsForDay = day => {
    if (!day) return [];
    const dateStr = `${month.year}-${String(month.month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return items.filter(i => calendarDateKey(i.scheduledDate || i.date) === dateStr);
  };
  const today = new Date();
  const isToday = day => day && today.getFullYear() === month.year && today.getMonth() === month.month && today.getDate() === day;
  const monthName = new Date(month.year, month.month).toLocaleString("en-US", {
    month: "long",
    year: "numeric"
  });
  const openSchedule = (type = "blog", day = selectedDay) => {
    const date = day ? etDateString(new Date(month.year, month.month, day, 12)) : etDateString(new Date());
    setScheduleForm(prev => ({
      ...prev,
      type,
      date,
      blogPostId: "",
      socialPostId: "",
      title: ""
    }));
    setFormError("");
    setNote(null);
    setShowSchedule(true);
  };
  const closeSchedule = () => {
    if (scheduling) return;
    setShowSchedule(false);
  };

  // What the form still lacks, in the order its fields appear.
  const missingField = () => {
    if (!scheduleForm.date) return "Pick a date";
    if (scheduleForm.type === "blog") return scheduleForm.blogPostId ? "" : "Pick a draft";
    return scheduleForm.socialPostId || scheduleForm.title.trim() ? "" : "Add a title";
  };
  const handleSchedule = async () => {
    if (scheduling) return;
    const missing = missingField();
    setFormError(missing);
    if (missing) return;
    const publishAt = `${scheduleForm.date}T${scheduleForm.time}:00`;
    setScheduling(true);
    try {
      if (scheduleForm.type === "blog") {
        await adminFetch(
          `/admin/content/schedule-blog/${scheduleForm.blogPostId}`,
          {
            method: "POST",
            body: JSON.stringify({
              publishAt,
              autoShareSocial: scheduleForm.autoShare,
            }),
          },
        );
      } else if (scheduleForm.socialPostId) {
        await scheduleSavedDraft(scheduleForm.socialPostId, publishAt);
      } else {
        await adminFetch("/admin/content/schedule-social", {
          method: "POST",
          body: JSON.stringify({
            title: scheduleForm.title.trim(),
            description: "",
            link: "",
            scheduledFor: publishAt,
            platforms: [],
          }),
        });
      }
      setNote({ text: "Scheduled" });
      setShowSchedule(false);
      loadCalendar();
    } catch (e) {
      setFormError(`Couldn't schedule: ${e.message}`);
    } finally {
      setScheduling(false);
    }
  };
  // Withdraws a blog schedule the run has not started (BLOG-05). The server
  // refuses once publishing has begun and names a preview PR left open.
  const handleUnschedule = async item => {
    if (unscheduling || !(await confirm("Unschedule this post?", { confirmLabel: "Unschedule" }))) return;
    setUnscheduling(item.id);
    setNote(null);
    try {
      const result = await adminFetch(`/admin/content/schedule/${item.id}`, { method: "DELETE" });
      setNote({ text: result.pr_number ? "Unscheduled. Its preview stays open in the post editor." : "Unscheduled" });
    } catch (e) {
      setNote({ error: true, text: `Couldn't unschedule: ${e.message}` });
    } finally {
      setUnscheduling(null);
      loadCalendar();
    }
  };
  const noteLine = note && <ActionFeedback error={note.error}>{note.text}</ActionFeedback>;
  return (
    <UiSurface density="comfortable" className="space-y-4">
      <MobileActionScope>
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-1">
            <Button variant="ghost" aria-label="Previous month" onClick={() => shiftMonth(-1)}><ChevronLeft aria-hidden size={18} /></Button>
            <h2 className="m-0 min-w-0 text-center text-18 font-medium text-zinc-900">{monthName}</h2>
            <Button variant="ghost" aria-label="Next month" onClick={() => shiftMonth(1)}><ChevronRight aria-hidden size={18} /></Button>
          </div>
          <MobileCreateAction onClick={() => openSchedule("blog")}>Schedule</MobileCreateAction>
        </div>
        {loadError && <ActionFeedback error onRetry={loadCalendar}>Calendar unavailable: {loadError}</ActionFeedback>}
        {!selectedDay && noteLine}
        <Card className="overflow-hidden">
          <div className="grid grid-cols-7 border-b border-hairline border-zinc-200">
            {DAYS.map(day => <div key={day} className="py-2 text-center text-ui-body font-medium text-ink-secondary">{day}</div>)}
          </div>
          {weeks.map((week, wi) => (
            <div key={wi} className="grid grid-cols-7 border-b border-hairline border-zinc-200 last:border-b-0">
              {week.map((day, di) => {
                const dayItems = getItemsForDay(day);
                const dateLabel = day ? new Date(month.year, month.month, day).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }) : "";
                return day ? (
                  <button key={di} type="button" aria-label={`${dateLabel}, ${dayItems.length} scheduled items`} aria-pressed={day === selectedDay}
                    onClick={() => pickDay(day === selectedDay ? null : day)}
                    className={`flex flex-col items-stretch justify-start min-w-0 min-h-[60px] md:min-h-[100px] border-0 border-r border-hairline border-zinc-200 last:border-r-0 p-1 text-ui-body text-left align-top cursor-pointer u-focus-ring ${day === selectedDay ? "bg-zinc-100" : isToday(day) ? "bg-zinc-50" : "bg-white"}`}>
                    {/* Phones show the day's count, like the Schedule month. Wider cells show the posts. */}
                    <span className="flex flex-col items-center gap-0.5 px-1 py-0.5 md:flex-row md:justify-between">
                      <span className={`u-nums ${isToday(day) ? "font-medium text-zinc-900" : "text-ink-secondary"}`}>{day}</span>
                      {dayItems.length > 0 && <span aria-hidden className="u-nums font-semibold text-[color:var(--waves-ocean)] md:hidden">{dayItems.length}</span>}
                    </span>
                    {dayItems.slice(0, 3).map((item, ii) => (
                      <span key={ii} title={`${TYPE_LABELS[item.type] || item.type}: ${item.title || ""}`} className="mb-0.5 hidden truncate rounded-xs bg-zinc-100 px-1 py-0.5 text-ui-body text-zinc-900 md:block">
                        <span className="font-medium text-ink-secondary">{TYPE_LABELS[item.type] || item.type}</span>{" · "}{item.title?.substring(0, 25)}
                      </span>
                    ))}
                    {dayItems.length > 3 && <span className="hidden px-1 text-ui-body text-ink-secondary md:block">+{dayItems.length - 3} more</span>}
                  </button>
                ) : <div key={di} className="min-h-[60px] md:min-h-[100px] border-r border-hairline border-zinc-200 last:border-r-0 bg-zinc-50" />;
              })}
            </div>
          ))}
        </Card>
        {selectedDay && (
          <DayReveal key={selectedDay}>
            <Card className="p-4">
              <h3 className="m-0 mb-3 text-ui-body font-medium text-zinc-900">{new Date(month.year, month.month, selectedDay).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}</h3>
              <ActionSlider label="Schedule on this day" className="mb-3" actions={["blog", "social"].map(kind => (
                { key: kind, label: `Schedule ${kind}`, onClick: () => openSchedule(kind, selectedDay) }
              ))} />
              {noteLine}
              {getItemsForDay(selectedDay).map((item, i) => (
                <div key={i} className="flex items-center gap-3 border-b border-hairline border-zinc-200 py-2 last:border-b-0 text-ui-body">
                  <div className="min-w-0 flex-1">
                    <div className="break-words font-medium text-zinc-900">{item.title}</div>
                    <div className="text-ink-secondary">
                      {platformNames(item.platforms) || TYPE_LABELS[item.type]}{" · "}
                      <span className={FAILED.has(item.status) ? "text-alert-fg" : undefined}>{statusLabel(item)}</span>
                    </div>
                  </div>
                  {canUnschedule(item) && (
                    <Button variant="ghost" onClick={() => handleUnschedule(item)} loading={unscheduling === item.id} disabled={Boolean(unscheduling)}>Unschedule</Button>
                  )}
                </div>
              ))}
            </Card>
          </DayReveal>
        )}
      </MobileActionScope>
      <Dialog open={showSchedule} onClose={closeSchedule} layer={250}>
        <DialogHeader><DialogTitle>Schedule</DialogTitle></DialogHeader>
        <DialogBody className="space-y-3">
          <Field label="Type">
            <Select value={scheduleForm.type} onChange={e => setScheduleForm(prev => ({ ...prev, type: e.target.value, blogPostId: "", socialPostId: "", title: "" }))}>
              <option value="blog">Blog</option><option value="social">Social</option>
            </Select>
          </Field>
          {scheduleForm.type === "blog" ? (
            <Field
              label="Draft"
              help={hiddenDrafts ? `${hiddenDrafts} draft${hiddenDrafts === 1 ? "" : "s"} with a PR, a failed publish or no body ${hiddenDrafts === 1 ? "is" : "are"} not listed.` : undefined}
              error={draftError ? `Couldn't load drafts: ${draftError}` : undefined}
            >
              <Select value={scheduleForm.blogPostId} onChange={e => setScheduleForm(prev => ({ ...prev, blogPostId: e.target.value }))}>
                <option value="">{loadingDrafts ? "Loading drafts..." : "Select draft..."}</option>
                {draftPosts.map(post => <option key={post.id} value={post.id}>{post.title}</option>)}
              </Select>
            </Field>
          ) : <SocialTarget form={scheduleForm} setForm={setScheduleForm} drafts={socialDrafts} loading={loadingSocialDrafts} error={socialDraftError} />}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_140px]">
            <Field label="Date"><Input type="date" value={scheduleForm.date} onChange={e => setScheduleForm(prev => ({ ...prev, date: e.target.value }))} /></Field>
            <Field label="Time"><Input type="time" value={scheduleForm.time} onChange={e => setScheduleForm(prev => ({ ...prev, time: e.target.value }))} /></Field>
          </div>
          {scheduleForm.type === "blog" && <Checkbox label="Share to social after the post is live" checked={scheduleForm.autoShare} onChange={e => setScheduleForm(prev => ({ ...prev, autoShare: e.target.checked }))} />}
          {formError && <ActionFeedback error>{formError}</ActionFeedback>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={closeSchedule} disabled={scheduling}>Cancel</Button>
          <Button onClick={handleSchedule} loading={scheduling}>Schedule</Button>
        </DialogFooter>
      </Dialog>
      {confirmDialog}
    </UiSurface>
  );
}
