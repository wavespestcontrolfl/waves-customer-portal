// Messages > Needs you (owner 2026-12-22): everything waiting on us, as one kind of row. Each feed is the read its own
// screen already uses, so a technician gets here what the server lets them see there.
import { adminFetch } from "../../../utils/admin-fetch";
import { formatPhone } from "../../../lib/formatPhone";
import { isReallyMissed } from "../callClassification";
import { getCallBackFromNumber, getCallBackTarget, getCallbackCustomerId, getCallDisplayName } from "../CallLogTabV2";
import { customerName, handledStatus, isPhoneAsk, markHandled, DONE_STATUSES, REPLY_KINDS } from "../PortalInboxTabV2";

const HOUR = 3_600_000;
const phoneKey = (phone) => String(phone || "").replace(/\D/g, "").slice(-10) || String(phone || "");
const MISSED_DAYS = 7;
export const isLate = (row, now = Date.now()) => now - row.at >= 2 * HOUR;
const list = (value) => {
  if (!Array.isArray(value)) throw new Error("This list is unavailable.");
  return value;
};
const post = (path, body, method = "POST") => adminFetch(path, { method, body: JSON.stringify(body) });

// One row per phone number: the newest text shows. The server says when the oldest one still waiting came (`waitingSince`).
function textRows(data) {
  const byPhone = new Map();
  list(data?.messages).filter((m) => m?.responseNeedsResponse === true).forEach((m) => {
    const key = phoneKey(m.from);
    byPhone.set(key, [...(byPhone.get(key) || []), m]);
  });
  return [...byPhone].map(([key, texts]) => {
    const sorted = texts.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const [newest] = sorted;
    return {
      key: `text:${key}`, type: "text", kind: "", name: newest.customerName || formatPhone(newest.from) || "Unknown sender",
      phone: newest.from, line: newest.to, customerId: newest.customerId, closed: newest.profileClosed, at: Math.min(...texts.map((m) => Date.parse(m.waitingSince || m.createdAt))),
      text: (newest.body || "").trim() || "Sent a photo",
      done: () => post("/admin/communications/conversations/triage", {
        conversationIds: [...new Set(texts.map((m) => m.conversationId).filter(Boolean))], messageIds: texts.map((m) => m.id),
        contactPhone: newest.from, action: "done", readBefore: newest.createdAt,
      }),
    };
  });
}

function callRow(call) {
  const phone = getCallBackTarget(call);
  const voicemail = !isReallyMissed(call);
  const doneAt = `/admin/voicemail/${encodeURIComponent(call.id)}/done`;
  const name = getCallDisplayName(call);
  return {
    key: `call:${call.id}`, type: voicemail ? "voicemail" : "missed", kind: voicemail ? "Voicemail" : "Missed call",
    name: /^\+?\d+$/.test(name) ? formatPhone(name) : name, phone, line: getCallBackFromNumber(call), callId: call.id,
    customerId: getCallbackCustomerId(call, phone), closed: call.profile_closed, at: Date.parse(call.created_at),
    recordingId: voicemail && call.recording_available ? call.recording_sid || call.id : null,
    text: voicemail ? call.transcription || "No transcript yet" : "No message left",
    done: () => adminFetch(doneAt, { method: "POST" }), undo: () => adminFetch(doneAt, { method: "DELETE" }),
  };
}
const callRows = (data) => list(data?.calls).map(callRow)
  .filter((row) => row.type === "voicemail" || Date.now() - row.at < MISSED_DAYS * 24 * HOUR);

const portalText = (item) => {
  if (item.kind === "booking") return `Started to book${item.service ? ` ${item.service}` : ""}, did not finish`;
  if (isPhoneAsk(item)) return "Wants a call about their estimate";
  return item.customerMessage || [item.subject, item.description].filter(Boolean).join(". ");
};
function portalRows(data) {
  return list(data?.items).map((item) => ({
    key: `portal:${item.kind}:${item.id}`, type: isPhoneAsk(item) ? "missed" : "portal", kind: "Portal request", name: customerName(item.customer),
    phone: item.customer?.phone, customerId: item.customer?.id, closed: item.customer?.profileClosed, at: Date.parse(item.createdAt), text: portalText(item), item,
    reply: data.replies === true && Boolean(item.customer?.id) && !isPhoneAsk(item) && REPLY_KINDS.includes(item.kind) ? { answerByText: data.answerByText === true } : null,
    done: async () => {
      if (!DONE_STATUSES[item.kind].includes(handledStatus(item, await markHandled(item)))) throw new Error("This changed, so it is still open.");
    },
  }));
}

const LEAD_TEXT = { hot_click: "Opened their quote link, did not finish", stale_draft: "Quote started, not sent", quiet_caller: "Nobody has quoted them yet" };
function leadRows(data) {
  const byLead = new Map();
  ["hotClicks", "staleDrafts", "quietCallers"].flatMap((bucket) => list(data?.[bucket])).forEach((lead) => {
    byLead.set(lead.leadId, [...(byLead.get(lead.leadId) || []), lead]);
  });
  return [...byLead].map(([leadId, [lead, ...rest]]) => ({
    leadId, quoteId: [lead, ...rest].find((item) => item.bucket === "stale_draft")?.estimateId || null,
    key: `lead:${leadId}`, type: "text", kind: "Lead", name: lead.name || formatPhone(lead.phone) || "Lead", phone: lead.phone,
    customerId: lead.customerId, closed: [lead, ...rest].some((item) => item.profileClosed), at: Math.min(...[lead, ...rest].map((item) => Date.parse(item.sortAt))), text: [lead.serviceLabel, LEAD_TEXT[lead.bucket]].filter(Boolean).join(". "),
    done: () => Promise.all([lead, ...rest].map(({ bucket }) => post("/admin/leads/followup-queue/dismiss", { leadId, bucket, reason: "handled" }))),
  }));
}

// Waiting texts come first, newest first, then their history: read on until the history starts.
const TEXT_PAGES = 5;
const moreTexts = (data) => data.hasMore === true && data.messages.at(-1)?.responseNeedsResponse === true;
async function loadTexts(path) {
  const byId = new Map();
  let page = 1;
  let data;
  do {
    data = await adminFetch(`${path}&page=${page}`);
    list(data?.messages).forEach((m) => byId.set(m.id, m));
    page += 1;
  } while (moreTexts(data) && page <= TEXT_PAGES);
  return { ...data, messages: [...byId.values()] };
}

const CALL_LIMIT = 500;
// Portal items past 14 days are not in this list; the Portal screen has them one by one.
const olderPortal = (data) => Object.values(data?.older || {}).reduce((sum, n) => sum + (Number(n) || 0), 0);

// `more`: some are waiting that this list does not hold, and `tab` is where they are.
export const FEEDS = {
  texts: { path: "/admin/communications/log?needsResponse=true&excludeHandled=true&waits=true&limit=200", load: loadTexts, tab: "sms", more: (data) => moreTexts(data) && "More texts", rows: textRows, failed: "Could not load texts." },
  calls: { path: `/ai/admin/calls?waiting=1&days=30&limit=${CALL_LIMIT}`, tab: "calls", more: (data) => data.calls.length >= CALL_LIMIT && "More calls", rows: callRows, failed: "Could not load calls and voicemail." },
  portal: { path: "/admin/portal-inbox", tab: "portal", more: (data) => (data.total > data.items.length ? "More portal requests" : olderPortal(data) > 0 && "Older portal requests"), rows: portalRows, failed: "Could not load portal requests." },
  leads: { path: "/admin/leads/followup-queue", rows: leadRows, failed: "Could not load leads." },
};
