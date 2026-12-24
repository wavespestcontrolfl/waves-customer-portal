// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearEmailDrafts, loadEmailDrafts, settleHeldEmail } from "../../../lib/emailDrafts";
import { adminFetch } from "./emailApi";
import useEmailEditor from "./useEmailEditor";

vi.mock("./emailApi", () => ({ adminFetch: vi.fn() }));

const mail = (id) => ({ id, from_address: `${id}@example.invalid`, subject: "Fixture", gmail_thread_id: `thread-${id}` });
const [a, b] = [mail("a"), mail("b")];
const sends = () => adminFetch.mock.calls.filter(([path]) => path === "/api/admin/email/send").map(([, options]) => JSON.parse(options.body));
let view;
const editor = () => view.result.current;
const reply = (email, text) => { act(() => { editor().setReplyDraft(email.id, text); }); act(() => { editor().handleReply(email, async () => {}); }); };
const forward = () => {
  act(() => { editor().setComposeForm(() => ({ to: "new@example.invalid", subject: "Fwd: Fixture", body: "", cc: "cc@example.invalid", bcc: "", files: [{ id: "f1", name: "f.pdf", size: 1 }], forward: { id: "a" } })); editor().setShowCompose(true); });
  act(() => { editor().handleComposeSend(async () => {}); });
};
const wait = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  adminFetch.mockReset().mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ success: true, messageId: "m1" }) }));
  view = renderHook(() => useEmailEditor("owner"));
});
afterEach(() => { cleanup(); clearEmailDrafts(); localStorage.clear(); vi.useRealTimers(); });

it("Undo puts a forward back with its Cc, file and original, and nothing is sent", async () => {
  forward();
  expect([editor().showCompose, editor().composeSending]).toEqual([false, true]);
  await wait(5000);
  act(() => { editor().undoSend(); });
  await wait(60000);
  expect(sends()).toEqual([]);
  expect(editor().showCompose).toBe(true);
  expect(editor().composeForm).toMatchObject({ cc: "cc@example.invalid", forward: { id: "a" }, files: [{ id: "f1" }] });
});

it("Undo after the wait does not stop or repeat the email", async () => {
  reply(a, "Once");
  await wait(10000);
  act(() => { editor().undoSend(); });
  await wait(60000);
  expect(sends()).toHaveLength(1);
});

it("a second tap during the wait, a schedule and an AI draft leave the held email alone", async () => {
  reply(a, "Once");
  act(() => { editor().handleReply(a, async () => {}); editor().handleReplySchedule(a, "2099-01-01T09:00"); editor().handleAiDraft(a, () => true); });
  await wait(10000);
  expect(adminFetch.mock.calls.map(([path]) => path)).toEqual(["/api/admin/email/send"]);
  expect(sends()[0].body).toBe("Once");
});

it("sending another email sends the held one at once and holds the new one, without waiting for Gmail", async () => {
  adminFetch.mockImplementation(() => new Promise(() => {}));
  reply(a, "First");
  reply(b, "Second");
  expect(sends().map((sent) => sent.body)).toEqual(["First"]);
  expect([editor().held.slot, editor().replySending("a")]).toEqual(["reply:b", true]);
  await wait(10000);
  expect(sends().map((sent) => sent.body)).toEqual(["First", "Second"]);
});

const leave = {
  "the page closes": () => window.dispatchEvent(new Event("pagehide")),
  "the phone locks or shows another app": () => {
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockRestore();
  },
  "the screen changes": () => view.unmount(),
};
it.each(Object.keys(leave))("sends the held email once, right away, when %s", async (how) => {
  reply(a, "On my way");
  act(leave[how]);
  expect(sends().map((sent) => sent.body)).toEqual(["On my way"]);
  expect(adminFetch.mock.calls[0][1].keepalive).toBe(true);
  await wait(60000);
  expect(sends()).toHaveLength(1);
});

const token = (technicianId, exp) => `x.${btoa(JSON.stringify({ type: "access", technicianId, role: "admin", tokenVersion: 1, exp }))}.x`;
it.each([
  ["another person signs in from another window", token("other", 9e9), 0],
  ["this login ends", null, 0],
  ["this login is renewed", token("owner", 9e9), 1],
])("when %s, the held email goes out only for the person who tapped Send", async (_, next, count) => {
  localStorage.setItem("waves_admin_token", token("owner", 8e9));
  reply(a, "Mine");
  if (next) localStorage.setItem("waves_admin_token", next); else localStorage.removeItem("waves_admin_token");
  view.unmount();
  await wait(60000);
  expect(sends()).toHaveLength(count);
  expect(loadEmailDrafts("owner").drafts.replies.a).toBe(count ? "" : "Mine");
});

it.each([["accepted", { success: true, messageId: "m1" }, true], ["refused", { status: "failed", error: "No" }, false]])("sign-out can wait for the held email to be %s, also after leaving Email", async (_, answer, settled) => {
  expect(settleHeldEmail()).toBeNull();
  let finish;
  adminFetch.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ ok: true, status: 200, json: async () => answer }); }));
  reply(a, "Before I go");
  view.unmount();
  const result = settleHeldEmail();
  expect(settleHeldEmail()).not.toBeNull();
  finish();
  await expect(result).resolves.toBe(settled);
  expect(settleHeldEmail()).toBeNull();
});

it.each([["other", false], ["owner", true]])("sign-out does not go on for a login that changed while it waited (now %s)", async (now, settled) => {
  localStorage.setItem("waves_admin_token", token("owner", 8e9));
  let finish;
  adminFetch.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ ok: true, status: 200, json: async () => ({ success: true, messageId: "m1" }) }); }));
  reply(a, "Before I go");
  const result = settleHeldEmail();
  localStorage.setItem("waves_admin_token", token(now, 9e9));
  finish();
  await expect(result).resolves.toBe(settled);
});

it.each([["accepted", { success: true, messageId: "m2" }, true], ["refused", { status: "failed", error: "No" }, false]])("an email sent while sign-out waits is sent and waited for too (%s)", async (_, answer, settled) => {
  const finish = [];
  adminFetch.mockImplementation(() => new Promise((resolve) => { finish.push((body) => resolve({ ok: true, status: 200, json: async () => body })); }));
  reply(a, "First");
  const result = settleHeldEmail();
  reply(b, "Second");
  finish[0]({ success: true, messageId: "m1" });
  await wait(0);
  expect(sends().map((sent) => sent.body)).toEqual(["First", "Second"]);
  finish[1](answer);
  await expect(result).resolves.toBe(settled);
});

it("a send with no answer in 15 seconds stops that sign-out and keeps the draft; the next one goes on", async () => {
  adminFetch.mockImplementation(() => new Promise(() => {}));
  reply(a, "Slow");
  const result = settleHeldEmail();
  await wait(15000);
  await expect(result).resolves.toBe(false);
  expect(loadEmailDrafts("owner").drafts.replies.a).toBe("Slow");
  expect(settleHeldEmail()).toBeNull();
});

it("a held email never goes out under another login", async () => {
  reply(a, "Mine");
  loadEmailDrafts("someone-else");
  await wait(60000);
  expect(sends()).toEqual([]);
});

it("warns before a reload during the wait, and not after Undo", () => {
  const warned = () => { const event = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; };
  reply(a, "Held");
  expect(warned()).toBe(true);
  act(() => { editor().undoSend(); });
  expect(warned()).toBe(false);
});
