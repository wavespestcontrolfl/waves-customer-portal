// @vitest-environment jsdom
// Cc, Bcc and Reply all: who a reply or a new email goes to, and that a draft keeps them.
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const adminFetch = vi.fn();
vi.mock("./emailApi", () => ({ adminFetch: (...args) => adminFetch(...args) }));

import { clearEmailDrafts, loadEmailDrafts } from "../../../lib/emailDrafts";
import { everyoneElse } from "./replyAddress";
import useEmailEditor from "./useEmailEditor";

// Leaving the page sends a held email at once, as at the end of the undo wait.
const skipUndo = () => window.dispatchEvent(new Event("pagehide"));

const answer = (body) => adminFetch.mockImplementation(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) }));
const posted = (path) => adminFetch.mock.calls.filter(([url]) => url === `/api/admin/email/${path}`).map(([, options]) => JSON.parse(options.body));
const email = { id: "e1", gmail_thread_id: "t1", from_address: "pat@example.com", subject: "Quote" };
const copies = { cc: "sam@example.com", bcc: "office@example.com" };
const editor = () => renderHook(() => useEmailEditor("u1")).result;
const edit = (change) => act(async () => { await change(); });

beforeEach(() => { clearEmailDrafts(); sessionStorage.clear(); answer({ success: true, messageId: "m1" }); });
afterEach(() => { cleanup(); adminFetch.mockReset(); });

it.each([
  ["incoming mail", { from_address: "pat@example.com", to_address: "Waves <Office@waves.example>, Sam <sam@example.com>", cc_address: '"Lee, Jo" <jo@example.com>, pat@example.com' }, "sam@example.com, jo@example.com"],
  ["our own sent mail", { label_ids: ["SENT"], from_address: "office@waves.example", to_address: "pat@example.com", cc_address: "sam@example.com" }, "sam@example.com"],
  ["mail to us alone", { from_address: "pat@example.com", to_address: "office@waves.example" }, ""],
])("Reply all on %s adds everyone but us and the person answered", (_, message, expected) => {
  expect(everyoneElse(message, "office@waves.example")).toBe(expected);
});

it("a reply sends its Cc and Bcc, shows them in the conversation, and clears both", async () => {
  const result = editor();
  let shown;
  await edit(() => { result.current.setReplyDraft("e1", "Yes."); result.current.setReplyCopies("e1", copies); });
  await edit(() => skipUndo(result.current.handleReply(email, async (_, row) => { shown = row; })));
  expect(posted("send")[0]).toMatchObject({ to: "pat@example.com", ...copies });
  expect(shown).toMatchObject({ cc_address: copies.cc, bcc_address: copies.bcc });
  expect(result.current.drafts.copies.e1).toBeUndefined();
});

it("a reply without them sends neither field", async () => {
  const result = editor();
  await edit(() => { result.current.setReplyDraft("e1", "Yes."); result.current.setReplyCopies("e1", { cc: " ", bcc: "" }); });
  await edit(() => skipUndo(result.current.handleReply(email, async () => {})));
  expect(Object.keys(posted("send")[0])).not.toEqual(expect.arrayContaining(["cc"]));
  expect(Object.keys(posted("send")[0])).not.toEqual(expect.arrayContaining(["bcc"]));
});

it("typing keeps a reply's Cc; a refused send keeps text and Cc; discarding drops both", async () => {
  answer({ status: "failed", error: 'Check the Cc address "sam".' });
  const result = editor();
  await edit(() => { result.current.setReplyCopies("e1", copies); result.current.setReplyDraft("e1", "Yes."); });
  await edit(() => skipUndo(result.current.handleReply(email, async () => {})));
  expect(result.current.sendFeedback.replies.e1.message).toContain('Check the Cc address "sam".');
  expect(result.current.drafts).toMatchObject({ replies: { e1: "Yes." }, copies: { e1: copies } });
  await edit(() => result.current.setReplyDraft("e1", "", null));
  expect(result.current.drafts.copies.e1).toBeUndefined();
});

it("scheduled emails carry them, and Cancel send brings them back", async () => {
  answer({ success: true, scheduled: { status: "scheduled" } });
  const result = editor();
  await edit(() => { result.current.setComposeForm(() => ({ to: "pat@example.com", subject: "Hi", body: "Text", ...copies })); result.current.setReplyDraft("e1", "Yes."); result.current.setReplyCopies("e1", copies); });
  await edit(() => result.current.handleComposeSchedule("2027-01-05T09:00"));
  await edit(() => result.current.handleReplySchedule(email, "2027-01-05T09:00"));
  expect(posted("schedule")).toEqual([expect.objectContaining(copies), expect.objectContaining(copies)]);
  expect(result.current.drafts.compose.cc).toBeUndefined();
  await edit(() => { result.current.restoreScheduledDraft({ to: "pat@example.com", subject: "Hi", draftText: "Text", ...copies }); result.current.restoreScheduledDraft({ replyEmailId: "e1", draftText: "Yes.", ...copies }); });
  expect(result.current.drafts).toMatchObject({ compose: copies, copies: { e1: copies } });
});

it("a new email whose Cc changed during the send keeps the newer draft", async () => {
  let finish;
  adminFetch.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const result = editor();
  await edit(() => result.current.setComposeForm(() => ({ to: "pat@example.com", subject: "Hi", body: "Text", ...copies })));
  await edit(() => { result.current.handleComposeSchedule("2027-01-05T09:00"); });
  await edit(() => result.current.setComposeForm((form) => ({ ...form, cc: "jo@example.com" })));
  await edit(() => finish({ ok: true, json: async () => ({ success: true, scheduled: { status: "scheduled" } }) }));
  expect(result.current.composeForm.cc).toBe("jo@example.com");
});

it("a reload keeps them, and a draft saved before Cc and Bcc still opens", () => {
  const compose = { to: "pat@example.com", subject: "Hi", body: "Text" };
  const reload = (drafts) => {
    clearEmailDrafts();
    sessionStorage.setItem("waves_admin_email_drafts_v1", JSON.stringify({ userId: "u1", drafts }));
    return loadEmailDrafts("u1").drafts;
  };
  expect(reload({ compose: { ...compose, ...copies }, replies: { e1: "Yes." }, copies: { e1: copies, e2: "bad" } }))
    .toEqual({ compose: { ...compose, ...copies }, replies: { e1: "Yes." }, copies: { e1: copies } });
  expect(reload({ compose, replies: { e1: "Yes." } })).toEqual({ compose, replies: { e1: "Yes." }, copies: {} });
});

// Marked as sent, or found queued after all: the draft goes only while it is still that email.
const settled = [["the same people", copies, false], ["someone added since", { ...copies, cc: "sam@example.com, jo@example.com" }, true]];

it.each(settled)("an unconfirmed reply marked as sent, with %s", async (_, now, kept) => {
  const result = editor();
  await edit(() => { result.current.setReplyDraft("e1", "Yes."); result.current.setReplyCopies("e1", copies); });
  adminFetch.mockRejectedValue(new Error("offline"));
  await edit(() => skipUndo(result.current.handleReply(email, async () => {})));
  await edit(() => result.current.setReplyCopies("e1", now));
  await edit(() => result.current.reconcileSend("reply:e1", "sent"));
  expect(result.current.drafts.replies.e1).toBe(kept ? "Yes." : "");
  expect(result.current.drafts.copies.e1).toEqual(kept ? now : undefined);
});

it.each(settled)("an unconfirmed scheduled reply found queued, with %s", async (_, now, kept) => {
  const result = editor();
  await edit(() => { result.current.setReplyDraft("e1", "Yes."); result.current.setReplyCopies("e1", copies); });
  adminFetch.mockRejectedValue(new Error("offline"));
  await edit(() => result.current.handleReplySchedule(email, "2027-01-05T09:00"));
  await edit(() => result.current.setReplyCopies("e1", now));
  answer({ success: true, scheduled: { status: "scheduled", sendAt: "2027-01-05T14:00:00Z", replyEmailId: "e1", draftText: "Yes.", ...copies } });
  await edit(() => result.current.confirmScheduleChecked("e1"));
  expect(result.current.drafts.copies.e1).toEqual(kept ? now : undefined);
});

it.each(settled)("a taken-back reply found in Sent, with %s", async (_, now, kept) => {
  const result = editor();
  await edit(() => { result.current.restoreScheduledDraft({ id: "s1", replyEmailId: "e1", draftText: "Yes.", mayHaveSent: true, ...copies }); });
  await edit(() => result.current.setReplyCopies("e1", now));
  await edit(() => result.current.resolveSentCheck("e1", true));
  expect(result.current.drafts.copies.e1).toEqual(kept ? now : undefined);
});

describe("Forward", () => {
  const message = { id: "e9", subject: "Plan", from_name: "Pat", attachments: [{ filename: "plan.pdf" }] };
  const forward = { id: "e9", from: "Pat", files: ["plan.pdf"] };

  it("opens a new email that needs only a recipient, and names the original to send", async () => {
    const result = editor();
    await edit(() => result.current.openForward(message));
    expect(result.current.showCompose).toBe(true);
    expect(result.current.composeForm).toEqual({ to: "", subject: "Fwd: Plan", body: "", forward });
    await edit(() => skipUndo(result.current.handleComposeSend(async () => {})));
    expect(posted("send")).toEqual([]);
    await edit(() => result.current.setComposeForm((form) => ({ ...form, to: "sam@example.com" })));
    await edit(() => { result.current.setComposeCopies({ cc: "jo@example.com", bcc: "" }); });
    await edit(() => skipUndo(result.current.handleComposeSend(async () => {})));
    expect(posted("send")[0]).toMatchObject({ to: "sam@example.com", cc: "jo@example.com", subject: "Fwd: Plan", body: "", forwardEmailId: "e9" });
    expect(result.current.composeForm).toEqual({ to: "", subject: "", body: "" });
  });

  it("a taken-back forward found in Sent is removed", async () => {
    const result = editor();
    await edit(() => { result.current.restoreScheduledDraft({ id: "s1", to: "sam@example.com", subject: "Fwd: Plan", draftText: "", forwardEmailId: "e9", mayHaveSent: true, ...copies }); });
    await edit(() => result.current.resolveSentCheck(null, true));
    expect(result.current.composeForm).toEqual({ to: "", subject: "", body: "" });
  });

  it("never replaces a new email in progress", async () => {
    const result = editor();
    await edit(() => result.current.setComposeForm((form) => ({ ...form, body: "Half written" })));
    await edit(() => result.current.openForward(message));
    expect(result.current.composeForm).toEqual({ to: "", subject: "", body: "Half written" });
    expect(result.current.sendFeedback.compose).toMatchObject({ error: true, message: expect.stringContaining("still in progress") });
  });

  it("a scheduled forward comes back as one, and a reload keeps it", async () => {
    const result = editor();
    await edit(() => { result.current.restoreScheduledDraft({ to: "sam@example.com", subject: "Fwd: Plan", draftText: "", forwardEmailId: "e9" }); });
    expect(result.current.composeForm.forward).toEqual({ id: "e9" });
    const saved = sessionStorage.getItem("waves_admin_email_drafts_v1");
    clearEmailDrafts();
    sessionStorage.setItem("waves_admin_email_drafts_v1", saved);
    expect(loadEmailDrafts("u1").drafts.compose.forward).toEqual({ id: "e9" });
  });
});
