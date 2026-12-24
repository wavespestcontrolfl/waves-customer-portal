// @vitest-environment jsdom
// Audit repro r1-comms-2: the manual reply from the admin Email tab posts
// `to: email.from_address` and never consults the stored `reply_to`, so a
// relayed message (contact form / ticketing, From = provider no-reply,
// Reply-To = the customer) is answered to the no-reply mailbox.
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const adminFetch = vi.fn();
vi.mock("./emailApi", () => ({ adminFetch: (...args) => adminFetch(...args) }));

import useEmailEditor from "./useEmailEditor";

// Leaving the page sends a held email at once, as at the end of the undo wait.
const skipUndo = () => window.dispatchEvent(new Event("pagehide"));

const json = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  adminFetch.mockImplementation(() => json({ success: true, status: "provider_accepted", messageId: "m1" }));
});
afterEach(() => { cleanup(); adminFetch.mockReset(); });

it("manual reply targets From, ignoring the stored Reply-To", async () => {
  const email = {
    id: "e1",
    from_address: "noreply@relay.example",
    from_name: "Forms Relay",
    reply_to: "customer@example.com",
    subject: "New inquiry",
    gmail_thread_id: "t1",
  };
  const { result } = renderHook(() => useEmailEditor("u1"));
  await act(async () => { result.current.setReplyDraft(email.id, "Thanks, we can come Tuesday."); });
  await act(async () => { await skipUndo(result.current.handleReply(email, async () => {})); });

  const sends = adminFetch.mock.calls.filter(([path, opts]) => path === "/api/admin/email/send" && opts?.method === "POST");
  expect(sends).toHaveLength(1);
  const body = JSON.parse(sends[0][1].body);
  // Expected (server draft rule, email-actions.js): reply_to || from_address.
  expect(body.to).toBe("customer@example.com");
});

it("a reply to our own sent email goes on to the person we wrote to, at once or scheduled", async () => {
  const email = {
    id: "e4", gmail_thread_id: "t4", subject: "Your visit", label_ids: ["SENT"],
    from_address: "office@mailbox.example", reply_to: "office@mailbox.example", to_address: "Pat Sample <customer@example.com>",
  };
  const { result } = renderHook(() => useEmailEditor("u1"));
  await act(async () => { result.current.setReplyDraft(email.id, "One more thing."); });
  await act(async () => { await result.current.handleReplySchedule(email, "2026-12-20T09:00"); });
  await act(async () => { result.current.setReplyDraft(email.id, "One more thing."); });
  let shown;
  await act(async () => { await skipUndo(result.current.handleReply(email, async (_, row) => { shown = row; })); });

  const posted = (path) => adminFetch.mock.calls.filter(([url, opts]) => url === path && opts?.method === "POST").map(([, opts]) => JSON.parse(opts.body).to);
  expect(posted("/api/admin/email/schedule")).toEqual(["Pat Sample <customer@example.com>"]);
  expect(posted("/api/admin/email/send")).toEqual(["Pat Sample <customer@example.com>"]);
  expect(shown.to_address).toBe("Pat Sample <customer@example.com>");
});

it.each([
  ["office@mailbox.example", "customer@example.com"],
  // A website form can put the person's address in the display name.
  ['"customer@example.com" <office@mailbox.example>', "customer@example.com"],
  ["customer@example.com <Office@mailbox.example>", "customer@example.com"],
  ["office@mailbox.example (Office, customer@example.com)", "customer@example.com"],
  ["Waves <Office@mailbox.example>, Pat Sample <customer@example.com>", "Waves <Office@mailbox.example>, Pat Sample <customer@example.com>"],
])("a mail we sent to %s is answered to the person, never to ourselves alone", async (to_address, expected) => {
  const email = {
    id: "e5", gmail_thread_id: "t5", subject: "Website form", label_ids: ["SENT", "INBOX"],
    from_address: "office@mailbox.example", reply_to: "customer@example.com", to_address,
  };
  const { result } = renderHook(() => useEmailEditor("u1"));
  await act(async () => { result.current.setReplyDraft(email.id, "Thanks, we can come Tuesday."); });
  await act(async () => { await skipUndo(result.current.handleReply(email, async () => {})); });

  expect(JSON.parse(adminFetch.mock.calls.find(([url]) => url === "/api/admin/email/send")[1].body).to).toBe(expected);
});

it("an immediate reply names the replied-to email so the server can add In-Reply-To", async () => {
  const email = { id: "e2", from_address: "customer@example.com", subject: "Question", gmail_thread_id: "t2" };
  const { result } = renderHook(() => useEmailEditor("u1"));
  await act(async () => { result.current.setReplyDraft(email.id, "Yes, Tuesday works."); });
  await act(async () => { await skipUndo(result.current.handleReply(email, async () => {})); });

  const sends = adminFetch.mock.calls.filter(([path, opts]) => path === "/api/admin/email/send" && opts?.method === "POST");
  expect(sends).toHaveLength(1);
  expect(JSON.parse(sends[0][1].body)).toMatchObject({ threadId: "t2", replyEmailId: "e2" });
});

it("C2-28 & H01: does not prepend duplicate Re: and sends X-Idempotency-Key + idempotencyKey", async () => {
  const email = { id: "e3", from_address: "customer@example.com", subject: "Re: Existing thread", gmail_thread_id: "t3" };
  const { result } = renderHook(() => useEmailEditor("u1"));
  await act(async () => { result.current.setReplyDraft(email.id, "Following up."); });
  await act(async () => { await skipUndo(result.current.handleReply(email, async () => {})); });

  const sends = adminFetch.mock.calls.filter(([path, opts]) => path === "/api/admin/email/send" && opts?.method === "POST");
  expect(sends).toHaveLength(1);
  const [, opts] = sends[0];
  const body = JSON.parse(opts.body);
  expect(body.subject).toBe("Re: Existing thread");
  expect(body.idempotencyKey).toBeTruthy();
  expect(opts.headers["X-Idempotency-Key"]).toBe(body.idempotencyKey);
});
