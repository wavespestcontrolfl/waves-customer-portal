// admin-ui-standard: v1
// client/src/pages/admin/NewsletterTabs.jsx
//
// Exposes the History and Subscribers views as named exports so
// NewsletterPage.jsx can host them as tabs alongside its Dashboard tab.
// The Automations tab is wired separately via EmailAutomationsPanelV2 —
// imported directly by NewsletterPage. There is no manual composer: the
// weekly issue is drafted and sent by the autopilot + proof flow.

import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  Download,
  Upload,
  UserPlus,
} from "lucide-react";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  ActionFeedback,
  Badge,
  Button,
  Card,
  cn,
  Field,
  Input, SearchInput,
  Checkbox,
  UiSurface,
} from "../../components/ui";
import SmoothLine from "../../components/dashboard/SmoothLine";
import { Exhibit } from "../../components/dashboard/exhibits";
import { MIN_BASE } from "../../lib/chartHeadlines";
import { newsletterHeadline } from "../../lib/salesHeadlines";
import { formatETDate } from "../../lib/timezone";
import { BarList, CHART_PRIMARY, CHART_PRIOR, CHART_WAITING, CHART_WARN, ChartFigures, SplitBar } from "../../components/dashboard/chartPrimitives";
import { SectionCreateButton } from "../../components/admin/AdminMobileActionSlot";
const API_BASE = import.meta.env.VITE_API_URL || "/api";
function formatEtDateTime(value) {
  if (!value) return "";
  return new Date(value).toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}
function parseSubscriberCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const input = String(text || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '"') {
      if (quoted && input[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else quoted = !quoted;
    } else if (ch === "," && !quoted) {
      row.push(cell);
      cell = "";
    } else if ((ch === "\n" || ch === "\r") && !quoted) {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((value) => value.trim())) rows.push(row);
  if (rows.length < 2) return [];
  const headers = rows[0].map((value) =>
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, ""),
  );
  const indexOf = (...keys) =>
    headers.findIndex((header) => keys.includes(header));
  const emailIndex = indexOf("email", "emailaddress");
  if (emailIndex < 0) throw new Error("This file needs an email column.");
  const firstIndex = indexOf("firstname", "first");
  const lastIndex = indexOf("lastname", "last");
  return rows
    .slice(1)
    .map((values) => ({
      email: values[emailIndex]?.trim() || "",
      firstName: firstIndex >= 0 ? values[firstIndex]?.trim() || "" : "",
      lastName: lastIndex >= 0 ? values[lastIndex]?.trim() || "" : "",
    }))
    .filter((subscriber) => subscriber.email);
}
function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data?.error || `HTTP ${r.status}`), { status: r.status, code: data?.code, detail: data });
    return data;
  });
}

// What POST /subscribers did, by its `action`. Anything else was a plain add.
const ADD_ANSWERS = {
  already_active: "{email} is already subscribed.",
  confirmed: "{email} was pending and is now subscribed.",
  already_pending: "{email} is still pending.",
};

// ── History ────────────────────────────────────────────────────────

// The last 8 newsletters that have had two days to be opened. A newer or tiny send would read as a false drop.
const OPEN_WAIT_MS = 48 * 60 * 60 * 1000;
function OpenRates({ sends }) {
  const rows = sends
    .filter((s) => s.status === "sent" && s.sent_at && s.delivered_count >= MIN_BASE && s.rates?.openRate != null)
    .filter((s) => Date.now() - new Date(s.sent_at).getTime() >= OPEN_WAIT_MS)
    .sort((a, b) => new Date(a.sent_at) - new Date(b.sent_at))
    .slice(-8)
    .map((s) => ({ key: s.id, value: s.rates.openRate, label: formatETDate(s.sent_at, { month: "short", day: "numeric" }) }));
  if (rows.length < 3) return null;
  return (
    <Exhibit card={false} className="border-b border-hairline border-zinc-200 p-4" headline={newsletterHeadline(rows.map((row) => row.value))}>
      <SmoothLine points={rows.map((row) => ({ ...row, name: row.label, text: `${Math.round(row.value * 100)}%` }))} />
    </Exhibit>
  );
}

// History reads the page-level /sends payload (NewsletterPage re-reads it
// when History opens, on focus, on an interval and after any action here),
// so delivery status and recovery controls stay current while the tab is
// open. Until a read that finished after History opened lands, it shows
// Loading, never an older list. A failed refresh keeps the last loaded rows
// on screen, marked as not refreshed, with a retry.
// The rows History offers an action on.
const hasSendAction = (s) => ["draft", "scheduled", "failed"].includes(s.status) || s.sending_stale || (s.status === "sent" && s.correctable);
// Refusals the resume route names, in staff words. Any other refusal gets the action's own line.
const SEND_REFUSALS = {
  STILL_SENDING: "This campaign is still sending.",
  ALREADY_CLAIMED: "This campaign is already being sent.",
  NOTHING_TO_RESUME: "Nobody is left to send to.",
  VALIDATION_FAILED: "This campaign did not pass its content checks. Nothing was sent.",
};
const quoted = (send, otherwise) => (send?.subject ? `"${send.subject}"` : otherwise);
// A failed campaign that never went out has no list to finish: Resume mails
// everyone on its list (prepareResumeCampaign), and the question says so.
function resumeQuestion(send) {
  const recovery = send.status === "sending";
  const lead = `${recovery ? "Recover" : "Resume"} ${quoted(send, "this campaign")}?`;
  if (send.resume_sends_to_all) return [`${lead} It never went out, so it is sent to everyone on its list.`, "Send to everyone"];
  return [`${lead} It is sent only to the people it has not reached yet.`, recovery ? "Recover send" : "Resume send"];
}

// The three campaign actions. Each asks first and names the campaign, and a yes
// counts only while the rows that carry an action are as they were when asked.
function useSendActions(sends, load) {
  const { ask, dialog, inform } = useAdminDialogs(JSON.stringify(sends.filter(hasSendAction)
    .map((s) => [s.id, s.status, s.subject, s.scheduled_for, s.sending_stale, s.correctable, s.resume_sends_to_all])));
  const inFlight = useRef(false);
  // `refused` is the answer for a route that said no (the row is not what it showed), `failed` the answer for a fault.
  const confirmed = async (question, options, run, refused, failed) => {
    if (inFlight.current) return;
    const yes = await ask(question, options);
    if (yes === null) inform("The campaigns changed while you were asked. Nothing was done.");
    if (!yes) return;
    inFlight.current = true;
    try {
      await run();
    } catch (e) {
      inform(SEND_REFUSALS[e.code] || ([400, 404, 409].includes(e.status) ? refused : failed));
    } finally {
      inFlight.current = false;
    }
    // Reload either way: a refused resume can still change the row (a campaign
    // that never went out returns to draft, a stale claim is released).
    load();
  };
  const find = (id) => sends.find((s) => s.id === id);
  const cancelSchedule = (id) => confirmed(
    `Cancel the scheduled send of ${quoted(find(id), "this campaign")} and return it to draft?`,
    { confirmLabel: "Cancel send", cancelLabel: "Keep scheduled" },
    () => adminFetch(`/admin/newsletter/sends/${id}/cancel-schedule`, {
        method: "POST",
      }),
    "This send is no longer scheduled. Nothing was cancelled.", "Could not cancel this send. Try again.",
  );
  const deleteDraft = (id) => confirmed(`Delete ${quoted(find(id), "this draft")}?`, { confirmLabel: "Delete draft" },
    () => adminFetch(`/admin/newsletter/sends/${id}`, { method: "DELETE" }),
    "This is no longer a draft. Nothing was deleted.", "Could not delete this draft. Try again.");
  const resumeSend = (send) => {
    const [question, confirmLabel] = resumeQuestion(send);
    return confirmed(question, { confirmLabel },
      () => adminFetch(`/admin/newsletter/sends/${send.id}/resume`, { method: "POST" }),
      "This campaign cannot be resumed as it stands. Nothing was sent.", "Could not resume this campaign. Try again.");
  };
  return { cancelSchedule, deleteDraft, resumeSend, dialog };
}

export function HistoryView({ sendsData, sendsLoading, sendsReads, onRefresh }) {
  const [openedAtRead] = useState(sendsReads);
  const fresh = sendsReads > openedAtRead;
  const [lastLoaded, setLastLoaded] = useState(null);
  useEffect(() => {
    if (fresh && sendsData) setLastLoaded(sendsData);
  }, [fresh, sendsData]);
  const shown = fresh ? sendsData || lastLoaded : null;
  const sends = shown?.sends || [];
  const loading = !fresh || (sendsLoading && !shown);
  const readFailed = fresh && !sendsLoading && !sendsData;
  // The campaign whose record is open. It is found in the list on every read, so its figures stay current.
  const [recordId, setRecordId] = useState(null);
  const record = recordId && sends.find((send) => send.id === recordId);
  const { cancelSchedule, deleteDraft, resumeSend, dialog } = useSendActions(sends, onRefresh);
  return (
    <UiSurface density="comfortable" className="space-y-4">
      {dialog}
      {record && <CampaignRecord key={record.id} send={record} onClose={() => setRecordId(null)} />}
      <Card className="p-0 overflow-hidden">
        <OpenRates sends={sends} />
        {readFailed && shown && (
          <ActionFeedback error onRetry={onRefresh} className="mx-4 mt-3">
            Campaigns could not be refreshed. This list may be out of date.
          </ActionFeedback>
        )}
        {loading ? (
          <div className="text-ui-body text-ink-secondary p-6 text-center">
            Loading…
          </div>
        ) : !shown ? (
          // Not loading with nothing to show: the read failed.
          <ActionFeedback error onRetry={onRefresh} className="m-4">
            Campaigns could not be loaded.
          </ActionFeedback>
        ) : sends.length === 0 ? (
          <div className="text-ui-body text-ink-secondary p-8 text-center">
            No campaigns yet.
          </div>
        ) : (
          <ul className="m-0 list-none p-0">
            {sends.map((s) => (
              <CampaignRow key={s.id} send={s}
                onOpen={(event) => {
                  event.currentTarget.focus({ preventScroll: true });
                  setRecordId(s.id);
                }}
                onDelete={() => deleteDraft(s.id)} onResume={() => resumeSend(s)} onCancel={() => cancelSchedule(s.id)}
              />
            ))}
          </ul>
        )}
      </Card>
    </UiSurface>
  );
}

// Over 2% of a send bounced, or over 0.1% of it was marked as spam: the two rates that put the sending address
// at risk. A handful of addresses says nothing about a rate.
const manyBounced = (s) => s.recipient_count >= MIN_BASE && s.rates?.bounceRate > 0.02;
const manySpam = (s) => s.delivered_count >= MIN_BASE && s.rates?.complaintRate > 0.001;
const sendDay = (at) => formatETDate(at, { month: "short", day: "numeric", year: "numeric" });
// What a campaign's row says under its subject: where it stands, or when it went out and how many opened it
// (as a count when the send was too small for a rate). A red fact is one that needs a look.
function sendFacts(s) {
  if (s.sending_stale) return [{ text: "Stalled", alert: true }];
  if (s.status === "sending") return [{ text: "Sending…" }];
  if (s.status === "failed") return [{ text: "Failed", alert: true }];
  if (s.status === "scheduled") return [{ text: s.scheduled_for ? `Scheduled for ${formatEtDateTime(s.scheduled_for)}` : "Scheduled" }];
  // A draft says when it was drafted, so an old one can be told from the current one.
  if (s.status === "draft") return [{ text: "Draft" }, s.created_at && { text: sendDay(s.created_at) }].filter(Boolean);
  return [
    s.sent_at && { text: sendDay(s.sent_at) },
    s.rates?.openRate != null && { text: s.delivered_count >= MIN_BASE ? `${Math.round(s.rates.openRate * 100)}% opened` : `${s.opened_count || 0} of ${s.delivered_count} opened` },
    manyBounced(s) && { text: `${pctLabel(s.rates.bounceRate)} bounced`, alert: true },
    manySpam(s) && { text: `${pctLabel(s.rates.complaintRate)} marked as spam`, alert: true },
  ].filter(Boolean);
}

// A campaign has a record once there is something in it: it went out, it has a second subject, or it stopped
// part way with addresses already queued (a worker that stops mid-send can leave recipient_count at 0).
const hasRecord = (s) => s.status === "sent" || s.recipient_count > 0 || Boolean(s.subject_b)
  || (["failed", "sending"].includes(s.status) && !s.resume_sends_to_all);

// One campaign: its subject and its facts, then the one action it offers. A tap opens its record when
// it has one. A subject is never cut short: most run past one line on a phone, so it wraps.
function CampaignRow({ send: s, onOpen, onDelete, onResume, onCancel }) {
  const Name = hasRecord(s) ? "button" : "div";
  return (
    <li className="flex items-center gap-2 border-b border-hairline border-zinc-200 pr-4 last:border-b-0">
      <Name {...(Name === "button" ? { type: "button", onClick: onOpen } : {})}
        className="u-focus-ring flex min-h-[64px] min-w-0 flex-1 flex-col justify-center border-0 bg-transparent px-4 py-2 text-left">
        <span className="block w-full text-14 font-medium text-zinc-900 [overflow-wrap:anywhere]">{s.subject || "No subject"}</span>
        <span className="block text-14 text-ink-secondary u-nums">
          {sendFacts(s).map((fact, i) => (
            <React.Fragment key={fact.text}>
              {i > 0 && " · "}
              <span className={fact.alert ? "text-alert-fg" : undefined}>{fact.text}</span>
            </React.Fragment>
          ))}
          {!hasRecord(s) && s.segment_filter && " · Segmented"}
        </span>
      </Name>
      {s.status === "draft" && <Button variant="ghost" onClick={onDelete}>Delete</Button>}
      {(s.status === "failed" || s.sending_stale || (s.status === "sent" && s.correctable)) && (
        <Button onClick={onResume}>{s.sending_stale ? "Recover" : "Resume"}</Button>
      )}
      {s.status === "scheduled" && <Button variant="ghost" onClick={onCancel}>Cancel schedule</Button>}
    </li>
  );
}

// One read for a campaign's record. A failed read is { error: true }; `retry` reads again.
function useRecordRead(path) {
  const [data, setData] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!path) return undefined;
    let current = true;
    setData(null);
    adminFetch(path).then((d) => current && setData(d), () => current && setData({ error: true }));
    return () => {
      current = false;
    };
  }, [path, attempt]);
  return [data, () => setAttempt((n) => n + 1)];
}

const ofWhole = (part, whole) => `${part || 0}${whole > 0 ? ` · ${Math.round(((part || 0) / whole) * 100)}%` : ""}`;

// A campaign's record: its figures as bars, then the A/B split, the quiz answers and the readers'
// reactions. The figures come with the row; the rest is read when the record opens, and a part with
// nothing in it leaves itself out.
function CampaignRecord({ send: s, onClose }) {
  const [detail, retryDetail] = useRecordRead(`/admin/newsletter/sends/${s.id}`);
  const [quiz, retryQuiz] = useRecordRead(s.has_quiz ? `/admin/newsletter/sends/${s.id}/quiz-results` : null);
  return (
    <Dialog open onClose={onClose}>
      <DialogHeader>
        <DialogTitle>{s.subject}</DialogTitle>
      </DialogHeader>
      <DialogBody className="space-y-4">
        <div className="flex flex-wrap items-center gap-2 text-ui-body text-ink-secondary">
          {formatEtDateTime(s.sent_at)}
          {s.segment_filter && <Badge tone="neutral">Segmented</Badge>}
        </div>
        <BarList label="Results" rows={[
          { label: "Sent", amount: s.recipient_count, value: s.recipient_count },
          { label: "Delivered", amount: s.delivered_count, value: ofWhole(s.delivered_count, s.recipient_count) },
          { label: "Opened", amount: s.opened_count, value: ofWhole(s.opened_count, s.delivered_count) },
          { label: "Clicked", amount: s.clicked_count, value: ofWhole(s.clicked_count, s.delivered_count) },
        ]} />
        <ChartFigures items={[
          ["Bounced", s.bounced_count, manyBounced(s) && "text-alert-fg"],
          ["Unsubscribed", s.unsubscribed_count],
          ["Marked as spam", s.complained_count, manySpam(s) && "text-alert-fg"],
        ]} />
        {(!detail || (s.has_quiz && !quiz)) && <div className="text-ui-body text-ink-tertiary">Loading…</div>}
        {detail?.error && <ActionFeedback error onRetry={retryDetail}>The rest of this campaign could not be loaded.</ActionFeedback>}
        <VariantBreakdown stats={detail?.variantStats} subjectA={s.subject} subjectB={s.subject_b} />
        {quiz?.error && <ActionFeedback error onRetry={retryQuiz}>The quiz answers could not be loaded.</ActionFeedback>}
        <QuizResultsBreakdown data={quiz} />
        <FeedbackBreakdown data={detail} />
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>Close</Button>
      </DialogFooter>
    </Dialog>
  );
}

// ── Quiz results breakdown ───────────────────────────────────────────
//
// Per-campaign in-email quiz responses from /sends/:id/quiz-results: answer
// counts (labeled via the server quiz config), total responses, and the
// response rate over recipients. Monochrome bars (zinc) — this is data, not
// an alert, so no decorative color.
function QuizResultsBreakdown({ data }) {
  if (!(data?.totalResponses > 0)) return null;
  return (
    <div className="space-y-3">
      <div className="text-ui-body text-ink-secondary u-nums">
        {data.totalResponses} response{data.totalResponses === 1 ? "" : "s"} ·{" "}
        {data.responseRate}% of {data.totalRecipients} recipient
        {data.totalRecipients === 1 ? "" : "s"}
      </div>
      {data.quizzes.map((q) => {
        const max = Math.max(1, ...q.answers.map((a) => a.count));
        return (
          <div
            key={q.quizId}
            className="border-hairline border-zinc-200 rounded-sm p-3 bg-white"
          >
            <div className="text-ui-body font-medium text-zinc-900 mb-2">
              {q.question}
            </div>
            <div className="space-y-1.5">
              {q.answers.map((a) => {
                const share = q.responses
                  ? Math.round((a.count / q.responses) * 100)
                  : 0;
                return (
                  <div
                    key={a.key}
                    className="flex items-center gap-2 text-ui-body"
                  >
                    <span className="w-28 shrink-0 text-ink-secondary truncate">
                      {a.label}
                    </span>
                    <span className="flex-1 h-3 bg-zinc-100 rounded-sm overflow-hidden">
                      <span
                        className="block h-full bg-[var(--waves-ocean)]"
                        style={{
                          width: `${Math.round((a.count / max) * 100)}%`,
                        }}
                      />
                    </span>
                    <span className="w-16 shrink-0 text-right u-nums text-ink-secondary">
                      {a.count} · {share}%
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ── Reader-feedback breakdown ────────────────────────────────────────
//
// 👍/😐/👎 rollup pulled from /sends/:id (server aggregates the deliveries
// table; one row per recipient so counts are people, not clicks). The
// "what was missing" tallies come from 👎 follow-up selections. Labels
// mirror the server-side allowlist in newsletter-feedback.js.

const FEEDBACK_REACTION_LABELS = [
  {
    key: "great",
    label: "👍 Great",
  },
  {
    key: "okay",
    label: "😐 Okay",
  },
  {
    key: "needs-work",
    label: "👎 Needs work",
  },
];
const FEEDBACK_MISSING_LABELS = {
  "closer-events": "Closer events",
  "local-news": "More local news",
  "restaurant-openings": "Restaurant openings",
  "family-activities": "Family activities",
  "home-tips": "Home tips",
};
function FeedbackBreakdown({ data }) {
  const reactions = data?.feedback?.reactions || {};
  const missing = data?.feedback?.missing || {};
  const total = Object.values(reactions).reduce((sum, n) => sum + n, 0);
  if (!total) return null;
  const max = Math.max(
    1,
    ...FEEDBACK_REACTION_LABELS.map((r) => reactions[r.key] || 0),
  );
  const missingEntries = Object.entries(FEEDBACK_MISSING_LABELS)
    .map(([key, label]) => ({
      key,
      label,
      count: missing[key] || 0,
    }))
    .filter((m) => m.count > 0);
  return (
    <div className="space-y-3">
      <div className="text-ui-body text-ink-secondary u-nums">
        {total} reaction{total === 1 ? "" : "s"}
      </div>
      <div className="border-hairline border-zinc-200 rounded-sm p-3 bg-white space-y-1.5">
        {FEEDBACK_REACTION_LABELS.map((r) => {
          const count = reactions[r.key] || 0;
          const share = total ? Math.round((count / total) * 100) : 0;
          return (
            <div key={r.key} className="flex items-center gap-2 text-ui-body">
              <span className="w-28 shrink-0 text-ink-secondary truncate">
                {r.label}
              </span>
              <span className="flex-1 h-3 bg-zinc-100 rounded-sm overflow-hidden">
                <span
                  className="block h-full bg-[var(--waves-ocean)]"
                  style={{
                    width: `${Math.round((count / max) * 100)}%`,
                  }}
                />
              </span>
              <span className="w-16 shrink-0 text-right u-nums text-ink-secondary">
                {count} · {share}%
              </span>
            </div>
          );
        })}
      </div>
      {missingEntries.length > 0 && (
        <div className="border-hairline border-zinc-200 rounded-sm p-3 bg-white">
          <div className="text-ui-body font-medium text-zinc-900 mb-2">
            What was missing
          </div>
          <div className="space-y-1 text-ui-body text-ink-secondary">
            {missingEntries.map((m) => (
              <div key={m.key} className="flex items-center justify-between">
                <span>{m.label}</span>
                <span className="u-nums">{m.count}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ── A/B variant breakdown ────────────────────────────────────────────
//
// Per-variant counts pulled from /sends/:id (server aggregates the
// deliveries table grouped by ab_variant). "Winner" is whichever variant
// has the higher open rate among delivered messages — same heuristic
// most ESPs use; falls back to no-winner when both rates are within
// half a percentage point.

function VariantBreakdown({ stats, subjectA, subjectB }) {
  const a = stats?.a;
  const b = stats?.b;
  if (!a && !b && !subjectB) return null;
  const openRate = (v) => (v && v.delivered ? v.opened / v.delivered : null);
  const aRate = openRate(a);
  const bRate = openRate(b);
  let winner = null;
  if (aRate != null && bRate != null && Math.abs(aRate - bRate) >= 0.005) {
    winner = aRate > bRate ? "a" : "b";
  }
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      {" "}
      <VariantCell
        letter="A"
        subject={subjectA}
        stats={a}
        rate={aRate}
        isWinner={winner === "a"}
      />{" "}
      <VariantCell
        letter="B"
        subject={subjectB}
        stats={b}
        rate={bRate}
        isWinner={winner === "b"}
      />{" "}
    </div>
  );
}
function VariantCell({ letter, subject, stats, rate, isWinner }) {
  return (
    <div
      className={cn(
        "border-hairline rounded-sm p-3 bg-white",
        isWinner ? "border-zinc-900" : "border-zinc-200",
      )}
    >
      {" "}
      <div className="flex items-center gap-2 mb-1 flex-wrap">
        {" "}
        <span className="text-ui-body text-ink-secondary">
          Variant {letter}
        </span>
        {isWinner && <Badge tone="strong">Winner</Badge>}
      </div>{" "}
      <div className="text-ui-body text-zinc-900 mb-2 [overflow-wrap:anywhere]">
        {subject || <em className="text-ink-tertiary">(missing)</em>}
      </div>
      {!stats ? (
        <div className="text-ui-body text-ink-tertiary">
          No deliveries recorded.
        </div>
      ) : (
        <div className="grid grid-cols-4 gap-2">
          {" "}
          <Stat label="Sent" value={stats.total} />{" "}
          <Stat label="Delivered" value={stats.delivered} />{" "}
          <Stat
            label="Opens"
            value={`${stats.opened}${rate != null ? ` · ${(rate * 100).toFixed(0)}%` : ""}`}
          />{" "}
          <Stat label="Clicks" value={stats.clicked} />{" "}
        </div>
      )}
    </div>
  );
}
function Stat({ label, value }) {
  return (
    <div className="text-right">
      {" "}
      <div className="u-nums font-medium text-zinc-900">
        {value}
      </div>{" "}
      <div className="text-ui-body text-ink-tertiary">{label}</div>{" "}
    </div>
  );
}

// Render a rate fraction (0..1) as a percentage, or "—" when null/undefined
// (zero-denominator) so an unmeasured rate isn't shown as a misleading 0%.
function pctLabel(rate) {
  if (rate === null || rate === undefined) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

// ── Subscribers ───────────────────────────────────────────────────

const SUBSCRIBERS_PAGE_SIZE = 100;
// What the list and the CSV ask for: nothing typed is the active list; typed text is searched across
// everyone, where a state word ("pending", "unsubscribed", "bounced", "all") is that state.
function subscriberScope(q) {
  const qs = new URLSearchParams();
  if (q.trim()) qs.set("q", q.trim());
  else qs.set("status", "active");
  return qs;
}
function subscriberQuery(q, offset) {
  const qs = subscriberScope(q);
  qs.set("limit", String(SUBSCRIBERS_PAGE_SIZE));
  qs.set("offset", String(offset));
  return qs;
}
// The Add subscriber box. `onAdded` gets the line that says what the add did.
function AddSubscriberDialog({ open, onClose, onAdded }) {
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  // The address the server said unsubscribed, and when: the next press of the
  // button, for that same address, is the second yes that re-adds it.
  const [optedOut, setOptedOut] = useState(null);
  const inFlightRef = useRef(false);
  const again = optedOut?.email === email;
  const close = () => {
    if (inFlightRef.current) return;
    setEmail("");
    setError("");
    setOptedOut(null);
    onClose();
  };
  const addSubscriber = async () => {
    if (!email || inFlightRef.current) return;
    inFlightRef.current = true;
    setAdding(true);
    setError("");
    try {
      const { action } = await adminFetch("/admin/newsletter/subscribers", {
        method: "POST",
        body: JSON.stringify(again ? { email, confirmResubscribe: true } : { email }),
      });
      inFlightRef.current = false;
      if (action === "skipped_inactive") {
        setError(`Not added: ${email} was paused for not opening.`);
      } else {
        onAdded(again ? `${email} is subscribed again.` : (ADD_ANSWERS[action] || "Added {email}.").replace("{email}", email));
        close();
      }
    } catch (e) {
      if (e.code === "UNSUBSCRIBED") setOptedOut({ email, at: e.detail?.unsubscribedAt });
      // A refused address comes back as a sentence; anything else is a fault to try again.
      else setError(e.status === 400 ? e.message : "Could not add this address. Try again.");
    } finally {
      inFlightRef.current = false;
      setAdding(false);
    }
  };
  return (
    <Dialog open={open} onClose={close} size="sm">
      <DialogHeader>
        <DialogTitle>Add subscriber</DialogTitle>
      </DialogHeader>
      <form onSubmit={(event) => { event.preventDefault(); addSubscriber(); }}>
        <DialogBody className="space-y-3">
          <Field label="Email address" required>
            <Input autoFocus type="text" inputMode="email" value={email} onChange={(event) => setEmail(event.target.value)} />
          </Field>
          {error && <ActionFeedback error>{error}</ActionFeedback>}
          {again && (
            <ActionFeedback error>
              {email} unsubscribed{optedOut.at ? ` on ${formatETDate(optedOut.at, { month: "short", day: "numeric", year: "numeric" })}` : ""}. Add them again only if they asked.
            </ActionFeedback>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={adding}>
            Cancel
          </Button>
          <Button type="submit" loading={adding} disabled={!email}>
            {again ? "Resubscribe" : "Add"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
// What an import did, from the route's counts.
function importAnswer({ inserted = 0, skipped = 0, confirmationsQueued: queued = 0 }, preConsented) {
  const parts = [preConsented ? `Added ${plural(inserted, "subscriber")}.` : `Added ${inserted.toLocaleString()} as pending.`];
  if (queued) parts.push(`${plural(queued, "confirmation email")} ${queued === 1 ? "is" : "are"} going out.`);
  if (skipped) parts.push(`Skipped ${skipped.toLocaleString()}: already on the list, repeated or not valid.`);
  return parts.join(" ");
}
// Import: pick a CSV, then one question that holds the consent choice and says
// who gets a confirmation email. `onDone` gets the line that says what happened.
function ImportSubscribers({ target, onDone }) {
  const [subscribers, setSubscribers] = useState(null);
  const [preConsented, setPreConsented] = useState(false);
  const [error, setError] = useState("");
  const [importing, setImporting] = useState(false);
  const inputRef = useRef(null);
  const inFlightRef = useRef(false);
  const close = () => {
    if (inFlightRef.current) return;
    setSubscribers(null);
    setError("");
  };
  const importCsv = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const parsed = parseSubscriberCsv(await file.text());
      if (!parsed.length) throw new Error("No addresses were found in this file.");
      setPreConsented(false);
      setSubscribers(parsed);
    } catch (e) {
      onDone(e.message, true);
    }
  };
  const confirmImport = async () => {
    if (!subscribers || inFlightRef.current) return;
    inFlightRef.current = true;
    setImporting(true);
    setError("");
    try {
      const result = await adminFetch("/admin/newsletter/subscribers/import", {
        method: "POST",
        body: JSON.stringify({ subscribers, source: "admin_import", preConsented }),
      });
      setSubscribers(null);
      onDone(importAnswer(result, preConsented));
    } catch (e) {
      // A refused file comes back as a sentence; anything else is a fault to try again.
      setError(e.status === 400 ? e.message : "Could not import this file. Try again.");
    } finally {
      inFlightRef.current = false;
      setImporting(false);
    }
  };
  return (
    <>
      <Input ref={inputRef} type="file" accept=".csv,text/csv" onChange={importCsv} className="hidden" aria-label="CSV file" />
      <SectionCreateButton target={target} icon={Upload} className="gap-2"
        onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); inputRef.current?.click(); }}>
        Import
      </SectionCreateButton>
      <Dialog open={Boolean(subscribers)} onClose={close} size="sm">
        <DialogHeader>
          <DialogTitle>Import subscribers?</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => { event.preventDefault(); confirmImport(); }}>
          <DialogBody className="space-y-3">
            <p className="text-ui-body text-ink-secondary">{plural(subscribers?.length || 0, "row")} in this file.</p>
            <Checkbox label="They already agreed to get our emails" checked={preConsented} disabled={importing}
              onChange={(event) => setPreConsented(event.target.checked)} />
            <p className="text-ui-body text-zinc-900">
              {preConsented
                ? "Each new address is subscribed right away. No confirmation email goes out."
                : "Each address that is new, or never got its confirmation email, gets one now and joins the list after they click it."}
            </p>
            {error && <ActionFeedback error>{error}</ActionFeedback>}
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={close} disabled={importing}>Cancel</Button>
            <Button type="submit" loading={importing} autoFocus>
              {preConsented ? "Import" : "Import and email"}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>
    </>
  );
}
// The unsubscribe question for one row. It sends the address the row showed, so a
// row that changed since is refused. `onDone` gets the line that says what happened.
function UnsubscribeDialog({ target, onClose, onDone }) {
  const [error, setError] = useState("");
  const [unsubscribing, setUnsubscribing] = useState(false);
  const inFlightRef = useRef(false);
  const close = () => {
    if (inFlightRef.current) return;
    setError("");
    onClose();
  };
  const removeSubscriber = async () => {
    if (!target || inFlightRef.current) return;
    inFlightRef.current = true;
    setUnsubscribing(true);
    setError("");
    try {
      const { alreadyUnsubscribed } = await adminFetch(`/admin/newsletter/subscribers/${target.id}`, {
        method: "DELETE",
        body: JSON.stringify({ email: target.email }),
      });
      onDone(alreadyUnsubscribed ? `${target.email} was already unsubscribed.` : `${target.email} is unsubscribed.`);
    } catch (e) {
      if (e.code === "SUBSCRIBER_CHANGED") onDone("This subscriber changed. Nothing was done.", true);
      else setError("Could not unsubscribe this address. Try again.");
    } finally {
      inFlightRef.current = false;
      setUnsubscribing(false);
    }
  };
  return (
    <Dialog open={Boolean(target)} onClose={close} size="sm">
      <DialogHeader>
        <DialogTitle>Unsubscribe subscriber?</DialogTitle>
      </DialogHeader>
      <form onSubmit={(event) => { event.preventDefault(); removeSubscriber(); }}>
        <DialogBody className="space-y-3">
          {target && <p className="text-ui-body text-ink-secondary u-nums">Unsubscribe {target.email}?</p>}
          {error && <ActionFeedback error>{error}</ActionFeedback>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={unsubscribing}>Cancel</Button>
          <Button type="submit" loading={unsubscribing} autoFocus>
            Unsubscribe
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
// The stored word for where an address came from, as staff say it.
const SOURCE_WORDS = {
  "astro-website": "Website",
  beehiiv_migration: "Beehiiv",
  beehiiv_migration_orphan: "Beehiiv",
  call_recording: "Phone call",
  out_of_area_waitlist: "Waitlist",
  admin_manual: "Added by staff",
  admin_import: "Imported",
};
const sourceWord = (source) => SOURCE_WORDS[source] || String(source || "").replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());

// One subscriber: the address, a mark only for a state that needs a look, then who, from where and since when (Eastern).
// Most active subscribers are customers, so that is not marked.
// Nothing is cut short: a long address or name wraps, and on a phone Unsubscribe sits under the text, not beside it.
function SubscriberRow({ subscriber: s, onUnsubscribe }) {
  const name = `${s.first_name || ""} ${s.last_name || ""}`.trim();
  const joined = s.subscribed_at ? formatETDate(s.subscribed_at, { month: "short", day: "numeric", year: "numeric" }) : "";
  return (
    <li className="flex flex-col gap-1 border-b border-hairline border-zinc-200 px-4 py-3 last:border-b-0 md:flex-row md:items-center md:gap-3">
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center gap-x-2 [&>.ui-tag]:whitespace-nowrap">
          <span className="text-ui-body text-zinc-900 u-nums">{s.email}</span>
          {s.status === "unsubscribed" && <Badge tone="neutral">Unsubscribed</Badge>}
          {s.status === "pending" && <Badge tone="neutral">Pending</Badge>}
          {s.bounce_count > 0 && <Badge tone="alert">{plural(s.bounce_count, "bounce")}</Badge>}
        </div>
        <div className="text-ui-body text-ink-tertiary">
          {[name, sourceWord(s.source), joined].filter(Boolean).join(" · ")}
        </div>
      </div>
      {s.status === "active" && <Button type="button" variant="ghost" className="self-end md:self-auto" onClick={onUnsubscribe}>Unsubscribe</Button>}
    </li>
  );
}

export function SubscribersView({ mobileActionTarget }) {
  const [subs, setSubs] = useState([]);
  const [counts, setCounts] = useState({});
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [offset, setOffset] = useState(0);
  const [status, setStatus] = useState("");
  const [statusError, setStatusError] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [unsubscribeTarget, setUnsubscribeTarget] = useState(null);
  const subscribersAbortRef = useRef(null);

  const showStatus = (message, error = false) => {
    setStatus(message);
    setStatusError(error);
  };
  // The first page of the list. Re-runs whenever the search changes (via
  // the useEffect below). Each run
  // gets a new controller, which loadMore uses to drop a page that belongs
  // to an older query.
  const load = useCallback(() => {
    subscribersAbortRef.current?.abort();
    const controller = new AbortController();
    subscribersAbortRef.current = controller;
    setLoading(true);
    setLoadingMore(false);
    setLoadError(false);
    const qs = subscriberQuery(q, 0);
    adminFetch(`/admin/newsletter/subscribers?${qs}`, { signal: controller.signal })
      .then((d) => {
        if (controller.signal.aborted) return;
        const next = d.subscribers || [];
        setSubs(next);
        setCounts(d.counts || {});
        setOffset(next.length);
        setHasMore(next.length === SUBSCRIBERS_PAGE_SIZE);
      })
      .catch((e) => {
        if (controller.signal.aborted || e.name === "AbortError") return;
        // The rows on screen belong to the previous query, so they go; the
        // failure shows with Retry instead of reading as an empty filter.
        setSubs([]);
        setHasMore(false);
        setLoadError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
  }, [q]);
  useEffect(() => {
    // A new search starts clean: the line from an earlier action goes.
    setStatus("");
    load();
    return () => subscribersAbortRef.current?.abort();
  }, [load]);
  // What an action did: its line, then the list as it is now.
  const acted = (message, error) => {
    showStatus(message, error);
    load();
  };
  const loadMore = async () => {
    // The list's controller stands for its query: load() aborts and
    // replaces it on every filter or search change (and on unmount), so a
    // page that answers after that belongs to an old query and is dropped
    // before it can touch the rows, offset or hasMore.
    const listController = subscribersAbortRef.current;
    const stale = () =>
      subscribersAbortRef.current !== listController || listController.signal.aborted;
    if (!listController || stale()) return;
    setLoadingMore(true);
    const qs = subscriberQuery(q, offset);
    try {
      const d = await adminFetch(`/admin/newsletter/subscribers?${qs}`);
      if (stale()) return;
      const next = d.subscribers || [];
      setSubs((prev) => [...prev, ...next]);
      setOffset((cur) => cur + next.length);
      setHasMore(next.length === SUBSCRIBERS_PAGE_SIZE);
    } catch {
      if (stale()) return;
      showStatus("More subscribers could not be loaded. Try again.", true);
    } finally {
      if (!stale()) setLoadingMore(false);
    }
  };
  const exportCsv = async () => {
    showStatus("Building CSV…");
    try {
      const qs = subscriberScope(q);
      // Bypass adminFetch's JSON parsing — this returns text/csv.
      const res = await fetch(
        `${API_BASE}/admin/newsletter/subscribers.csv?${qs}`,
        {
          headers: {
            Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
          },
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `newsletter-subscribers-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showStatus("CSV downloaded.");
    } catch {
      showStatus("Could not build the CSV. Try again.", true);
    }
  };
  // A state with no rows comes back with no count: that is 0, and it gets no part in the bar.
  const n = (state) => counts[state] || 0;
  const bar = [
    { label: "Active", amount: n("active"), color: CHART_PRIMARY },
    { label: "Pending", amount: n("pending"), color: CHART_WAITING },
    { label: "Unsubscribed", amount: n("unsubscribed"), color: CHART_PRIOR },
    { label: "Other", amount: n("all") - n("active") - n("pending") - n("unsubscribed"), color: CHART_WARN },
  ].filter((part) => part.amount > 0);
  return (
    <UiSurface density="comfortable" className="space-y-4">
      <Card className="p-0 overflow-hidden">
        {/* On a phone Add and Import sit above the sections (the mobile slot); Export stays beside the search. */}
        <div className="flex items-center gap-2 border-b border-hairline border-zinc-200 p-4">
          <div className="min-w-0 flex-1 md:w-72 md:flex-none">
            <SearchInput value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search subscribers" />
          </div>
          <div className="flex items-center gap-2 md:ml-auto">
            <SectionCreateButton target={mobileActionTarget} icon={UserPlus} className="gap-2"
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                setAddOpen(true);
              }}
            >
              Add
            </SectionCreateButton>
            <ImportSubscribers target={mobileActionTarget} onDone={(message, error) => (error ? showStatus(message, true) : acted(message))} />
            <Button onClick={exportCsv} className="gap-2">
              <Download size={14} strokeWidth={1.75} className="shrink-0" aria-hidden />
              Export
            </Button>
          </div>
        </div>
        {bar.length > 0 && (
          <div className="border-b border-hairline border-zinc-200 px-4 py-3">
            <SplitBar parts={bar} />
          </div>
        )}
        {status && (
          <ActionFeedback error={statusError} className="mx-4 mt-3">
            {status}
          </ActionFeedback>
        )}
        {loading && !subs.length ? (
          <div className="text-ui-body text-ink-secondary p-6 text-center">
            Loading…
          </div>
        ) : loadError ? (
          <ActionFeedback error onRetry={load} className="m-4">
            Subscribers could not be loaded.
          </ActionFeedback>
        ) : subs.length === 0 ? (
          <div className="text-ui-body text-ink-secondary p-8 text-center">
            No subscribers found.
          </div>
        ) : (
          // Rows of the last list stay while the next one is read; a slow read dims them.
          <ul aria-busy={loading} className={cn("m-0 list-none p-0 transition-opacity", loading && "opacity-50 delay-300")}>
            {subs.map((s) => (
              <SubscriberRow key={s.id} subscriber={s}
                onUnsubscribe={(event) => {
                  event.currentTarget.focus({ preventScroll: true });
                  setUnsubscribeTarget({ id: s.id, email: s.email });
                }}
              />
            ))}
            {hasMore && !loading && (
              <li className="px-5 py-4 text-center">
                <Button onClick={loadMore} disabled={loadingMore}>
                  {loadingMore ? "Loading…" : "Load"}
                </Button>
              </li>
            )}
          </ul>
        )}
      </Card>
      <AddSubscriberDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onAdded={acted}
      />
      <UnsubscribeDialog
        target={unsubscribeTarget}
        onClose={() => setUnsubscribeTarget(null)}
        onDone={(message, error) => { setUnsubscribeTarget(null); acted(message, error); }}
      />
    </UiSurface>
  );
}
