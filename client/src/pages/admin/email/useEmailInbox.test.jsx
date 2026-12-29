// @vitest-environment jsdom
import React from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const adminFetch = vi.fn();
vi.mock("./emailApi", () => ({ adminFetch: (...args) => adminFetch(...args) }));
const saveBlobNative = vi.fn(async () => false);
vi.mock("../../../native/nativeFile", () => ({ saveBlobNative: (...args) => saveBlobNative(...args) }));

import useEmailInbox from "./useEmailInbox";
import { _resetAdminReadCacheForTests } from "../../../lib/adminReadCache";

afterEach(_resetAdminReadCacheForTests);

const json = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

function inboxCalls() {
  return adminFetch.mock.calls
    .map(([path]) => path)
    .filter((path) => path.startsWith("/api/admin/email/inbox"));
}

describe("useEmailInbox search (F0579)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    adminFetch.mockImplementation((path) => {
      if (path.startsWith("/api/admin/email/oauth/status")) return json({ connected: true });
      if (path.startsWith("/api/admin/email/inbox")) return json({ emails: [], total: 0 });
      return json({});
    });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    adminFetch.mockReset();
  });

  it("sends one inbox request after the typing pause, not one per keystroke", async () => {
    const wrapper = ({ children }) => <MemoryRouter initialEntries={["/admin/communications"]}>{children}</MemoryRouter>;
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    // Searching from page 2: the page reset must ride the same commit as
    // the query, or the list asks for page 1 of the OLD query first.
    act(() => { result.current.setPage(2); });
    await act(async () => { await Promise.resolve(); });
    const before = inboxCalls().length;
    expect(before).toBeGreaterThan(0);
    expect(inboxCalls()[before - 1]).toContain("page=2");

    act(() => { result.current.setSearch("p"); });
    act(() => { result.current.setSearch("pr"); });
    act(() => { result.current.setSearch("price"); });
    await act(async () => { vi.advanceTimersByTime(299); });
    expect(inboxCalls().length).toBe(before);

    await act(async () => { vi.advanceTimersByTime(1); });
    const after = inboxCalls();
    expect(after.length).toBe(before + 1);
    expect(after[after.length - 1]).toContain("search=price");
    expect(after[after.length - 1]).toContain("page=1");
  });
});

describe("useEmailInbox reclassify and attachment feedback", () => {
  const wrapper = ({ children }) => <MemoryRouter initialEntries={["/admin/communications"]}>{children}</MemoryRouter>;
  const row = { id: "m1", classification: "quarantined", is_read: true };
  const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }); };
  let handlers;
  beforeEach(() => {
    handlers = {};
    adminFetch.mockImplementation((path, options) => {
      if (path.startsWith("/api/admin/email/oauth/status")) return json({ connected: true });
      if (path.startsWith("/api/admin/email/inbox")) return json({ emails: [row], total: 1 });
      const custom = Object.keys(handlers).find((prefix) => path.startsWith(prefix));
      if (custom) return handlers[custom](path, options);
      return json({});
    });
  });
  afterEach(() => { cleanup(); adminFetch.mockReset(); });

  it("surfaces the server's reclassify error and re-reads the row after a partial success", async () => {
    const serverError = "Reclassified, but the follow-up action failed — quarantine kept; run reclassify again to retry it";
    handlers["/api/admin/email/message/m1/reclassify"] = () => Promise.resolve({ ok: false, status: 502, json: () => Promise.resolve({ error: serverError }) });
    handlers["/api/admin/email/message/m1"] = () => json({ ...row, classification: "quote_request" });
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    await act(async () => { await result.current.handleReclassify("m1"); });
    expect(result.current.actionFeedback).toEqual({ error: true, message: serverError });
    expect(adminFetch.mock.calls.some(([path]) => path === "/api/admin/email/message/m1")).toBe(true);
    expect(result.current.visibleEmails.find((email) => email.id === "m1").classification).toBe("quote_request");
  });

  it("does not re-read an unread row, since that GET marks it read server-side", async () => {
    adminFetch.mockImplementation((path) => {
      if (path.startsWith("/api/admin/email/oauth/status")) return json({ connected: true });
      if (path.startsWith("/api/admin/email/inbox")) return json({ emails: [{ ...row, is_read: false }], total: 1 });
      if (path.endsWith("/reclassify")) return Promise.resolve({ ok: false, status: 502, json: () => Promise.resolve({ error: "Reclassified, but the follow-up action failed" }) });
      return json({});
    });
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    await act(async () => { await result.current.handleReclassify("m1"); });
    expect(result.current.actionFeedback).toEqual({ error: true, message: "Reclassified, but the follow-up action failed" });
    expect(adminFetch.mock.calls.some(([path]) => path === "/api/admin/email/message/m1")).toBe(false);
  });

  it("falls back to the generic reclassify message when the failure carries no payload", async () => {
    handlers["/api/admin/email/message/m1/reclassify"] = () => Promise.resolve({ ok: false, status: 500, json: () => Promise.reject(new Error("no body")) });
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    await act(async () => { await result.current.handleReclassify("m1"); });
    expect(result.current.actionFeedback).toEqual({ error: true, message: "Could not reclassify the email. Try again." });
  });

  it("offers no label list when the server sends none or cannot be read", async () => {
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    expect(result.current.reclassifyLabels).toEqual([]);
    handlers["/api/admin/email/reclassify-options"] = () => Promise.reject(new Error("offline"));
    const { result: unreadable } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    expect(unreadable.current.reclassifyLabels).toEqual([]);
  });

  it("loads the label list and posts the picked label", async () => {
    handlers["/api/admin/email/reclassify-options"] = () => json({ categories: ["lead_inquiry", "spam"] });
    handlers["/api/admin/email/message/m1/reclassify"] = () => json({ classification: { category: "spam", confidence: 1 } });
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    expect(result.current.reclassifyLabels).toEqual(["lead_inquiry", "spam"]);
    await act(async () => { await result.current.handleReclassify("m1", "spam"); });
    const call = adminFetch.mock.calls.find(([path]) => path === "/api/admin/email/message/m1/reclassify");
    expect(call[1]).toEqual({ method: "POST", body: JSON.stringify({ classification: "spam" }) });
    expect(result.current.visibleEmails.find((email) => email.id === "m1").classification).toBe("spam");
    expect(result.current.actionFeedback).toEqual({ message: "Email reclassified." });
    // Run-the-AI-again sends no body, as before.
    await act(async () => { await result.current.handleReclassify("m1"); });
    const again = adminFetch.mock.calls.filter(([path]) => path === "/api/admin/email/message/m1/reclassify")[1];
    expect(again[1]).toEqual({ method: "POST" });
  });

  it("drops the error from a superseded attachment download", async () => {
    const createObjectURL = vi.fn(() => "blob:one");
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    let rejectFirst;
    let first = true;
    handlers["/api/admin/email/message/m1/attachment/"] = () => {
      if (first) { first = false; return new Promise((_, reject) => { rejectFirst = reject; }); }
      return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob(["x"])) });
    };
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    const att = { gmail_attachment_id: "a1", filename: "receipt.pdf" };
    let pending;
    act(() => { pending = result.current.handleDownloadAttachment(row, att); });
    await act(async () => { await result.current.handleDownloadAttachment(row, att); });
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    await act(async () => { rejectFirst(new Error("network")); await pending; });
    expect(result.current.actionFeedback).toBeNull();
  });

  it("hands the phone one attachment at a time, so a file of the same name cannot replace the one being shared", async () => {
    let closeSheet;
    saveBlobNative.mockClear();
    saveBlobNative.mockImplementationOnce(() => new Promise((resolve) => { closeSheet = resolve; })).mockResolvedValueOnce(true);
    handlers["/api/admin/email/message/m1/attachment/"] = () => Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob(["x"])) });
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    let both;
    act(() => { both = ["a1", "a2"].map((id) => result.current.handleDownloadAttachment(row, { gmail_attachment_id: id, filename: "invoice.pdf" })); });
    await flush();
    expect(saveBlobNative).toHaveBeenCalledTimes(1);
    await act(async () => { closeSheet(true); await Promise.all(both); });
    expect(saveBlobNative).toHaveBeenCalledTimes(2);
    expect(result.current.actionFeedback).toBeNull();
  });

  it("reads the counts again after a star", async () => {
    handlers["/api/admin/email/message/m1/star"] = () => json({ is_starred: true });
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    const counts = () => adminFetch.mock.calls.filter(([path]) => path === "/api/admin/email/stats").length;
    const before = counts();
    await act(async () => { await result.current.handleStar({ stopPropagation: () => {} }, row); });
    expect(result.current.visibleEmails[0].is_starred).toBe(true);
    expect(counts()).toBe(before + 1);
  });

  it("shows a sent reply at once, and once only when the mail sync brings it", async () => {
    const email = { ...row, gmail_thread_id: "t1" };
    const reply = { id: "sent:g2", gmail_id: "g2", gmail_thread_id: "t1", body_text: "Example answer" };
    let synced = [{ id: "m1", gmail_id: "g1", gmail_thread_id: "t1" }];
    handlers["/api/admin/email/thread/t1"] = () => json({ thread: synced });
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    await act(async () => { await result.current.openEmail(email); });
    await act(async () => { await result.current.loadThread(email, reply); });
    expect(result.current.thread.map((message) => message.id)).toEqual(["m1", "sent:g2"]);
    synced = [...synced, { id: "m2", gmail_id: "g2", gmail_thread_id: "t1" }];
    await act(async () => { await result.current.loadThread(email); });
    expect(result.current.thread.map((message) => message.id)).toEqual(["m1", "m2"]);
  });

  it("shows a sent reply when another message of the same conversation is open by then, and not in another one", async () => {
    const first = { ...row, gmail_thread_id: "t1" };
    handlers["/api/admin/email/thread/t1"] = () => json({ thread: [{ id: "m1", gmail_id: "g1", gmail_thread_id: "t1" }] });
    handlers["/api/admin/email/thread/t2"] = () => json({ thread: [{ id: "n1", gmail_id: "h1", gmail_thread_id: "t2" }] });
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    await act(async () => { await result.current.openEmail({ ...first, id: "m9" }); });
    await act(async () => { await result.current.loadThread(first, { id: "sent:g2", gmail_id: "g2", gmail_thread_id: "t1" }); });
    expect(result.current.thread.map((message) => message.id)).toEqual(["m1", "sent:g2"]);
    await act(async () => { await result.current.openEmail({ ...row, id: "n1", gmail_thread_id: "t2" }); });
    expect(result.current.thread.map((message) => message.id)).toEqual(["n1"]);
  });

  it("still reports the error when the latest attachment download fails", async () => {
    handlers["/api/admin/email/message/m1/attachment/"] = () => Promise.reject(new Error("network"));
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    await act(async () => { await result.current.handleDownloadAttachment(row, { gmail_attachment_id: "a1" }); });
    expect(result.current.actionFeedback).toEqual({ error: true, message: "Could not download the attachment. Try again.", source: "attachment" });
  });
});

describe("useEmailInbox opening a linked email", () => {
  const flush = async () => { await act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); }); };
  afterEach(() => { cleanup(); adminFetch.mockReset(); });

  // GET /message/:id marks the email read in Gmail first and answers the
  // state it reached. An email Gmail would not mark comes back unread: the
  // hook's own read request retries it, and its failure is shown.
  it.each([
    ["Gmail marked it read", true, 0],
    ["Gmail would not mark it", false, 1],
  ])("%s on open", async (_label, isRead, readPosts) => {
    adminFetch.mockImplementation((path, options) => {
      if (path.startsWith("/api/admin/email/oauth/status")) return json({ connected: true });
      if (path.startsWith("/api/admin/email/inbox")) return json({ emails: [], total: 0 });
      if (path === "/api/admin/email/message/m1") return json({ id: "m1", gmail_thread_id: "t1", is_read: isRead });
      if (path === "/api/admin/email/message/m1/read" && options?.method === "POST") {
        return Promise.resolve({ ok: false, status: 502, json: () => Promise.resolve({ error: "Gmail did not accept the change. Try again." }) });
      }
      return json({ thread: [] });
    });
    const wrapper = ({ children }) => <MemoryRouter initialEntries={["/admin/communications?id=m1"]}>{children}</MemoryRouter>;
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    const posts = adminFetch.mock.calls.filter(([path, options]) => path === "/api/admin/email/message/m1/read" && options?.method === "POST");
    expect(result.current.selectedEmail?.id).toBe("m1");
    expect(posts).toHaveLength(readPosts);
    if (readPosts > 0) expect(JSON.parse(posts[0][1].body)).toEqual({ is_read: true });
    expect(result.current.actionFeedback).toEqual(isRead ? null : { error: true, message: "The email could not be marked as read.", source: "read" });
  });

  it("C2-05: syncs GET /message/:id read state into the inbox list so clicking the row never flips it back", async () => {
    adminFetch.mockImplementation((path) => {
      if (path.startsWith("/api/admin/email/oauth/status")) return json({ connected: true });
      if (path.startsWith("/api/admin/email/inbox")) return json({ emails: [{ id: "m1", gmail_thread_id: "t1", is_read: false }], total: 1 });
      if (path === "/api/admin/email/message/m1") return json({ id: "m1", gmail_thread_id: "t1", is_read: true });
      return json({ thread: [] });
    });
    const wrapper = ({ children }) => <MemoryRouter initialEntries={["/admin/communications?id=m1"]}>{children}</MemoryRouter>;
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    expect(result.current.visibleEmails.find((e) => e.id === "m1")?.is_read).toBe(true);
  });

  it("C2-28: syncs updated email fields, stats, and digest after reclassify", async () => {
    adminFetch.mockImplementation((path) => {
      if (path.startsWith("/api/admin/email/oauth/status")) return json({ connected: true });
      if (path.startsWith("/api/admin/email/inbox")) return json({ emails: [{ id: "m1", classification: "spam", auto_action: "spam_quarantined", is_starred: false, is_read: true }], total: 1 });
      if (path === "/api/admin/email/message/m1/reclassify") {
        return json({
          classification: { category: "complaint", confidence: 1 },
          email: { id: "m1", classification: "complaint", auto_action: "complaint_flagged", is_starred: true, is_read: true },
        });
      }
      return json({});
    });
    const wrapper = ({ children }) => <MemoryRouter initialEntries={["/admin/communications"]}>{children}</MemoryRouter>;
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();
    const statsBefore = adminFetch.mock.calls.filter(([p]) => p === "/api/admin/email/stats").length;
    await act(async () => { await result.current.handleReclassify("m1", "complaint"); });
    const updated = result.current.visibleEmails.find((e) => e.id === "m1");
    expect(updated).toMatchObject({ classification: "complaint", auto_action: "complaint_flagged", is_starred: true });
    expect(adminFetch.mock.calls.filter(([p]) => p === "/api/admin/email/stats").length).toBeGreaterThan(statsBefore);
  });

  it("handleBlockSender blocks the normalized sender address via POST /api/admin/email/block and surfaces errors", async () => {
    adminFetch.mockImplementation((path, opts) => {
      if (path.startsWith("/api/admin/email/oauth/status")) return json({ connected: true });
      if (path.startsWith("/api/admin/email/inbox")) return json({ emails: [], total: 0 });
      if (path === "/api/admin/email/block") {
        const body = JSON.parse(opts.body);
        if (body.email_address === "protected@customer.example") {
          return Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ error: "Cannot block a protected sender" }) });
        }
        if (body.email_address === "outage@cold.example") {
          return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ error: "Service unavailable" }) });
        }
        return json({ id: "blk-1", email_address: body.email_address });
      }
      return json({});
    });
    const wrapper = ({ children }) => <MemoryRouter initialEntries={["/admin/communications"]}>{children}</MemoryRouter>;
    const { result } = renderHook(() => useEmailInbox(true, () => {}), { wrapper });
    await flush();

    await act(async () => {
      await result.current.handleBlockSender({ id: "m-spam", from_address: "Cold Pitch <Spam@Cold.Example>" });
    });
    const blockCall = adminFetch.mock.calls.find(([p]) => p === "/api/admin/email/block");
    expect(JSON.parse(blockCall[1].body)).toMatchObject({ email_address: "spam@cold.example", domain: null });
    expect(result.current.actionFeedback).toMatchObject({ error: false });
    expect(result.current.actionFeedback.message).toContain("spam@cold.example");

    await act(async () => {
      await result.current.handleBlockSender({ id: "m-cust", from_address: "protected@customer.example" });
    });
    expect(result.current.actionFeedback).toEqual({ error: true, message: "Cannot block a protected sender" });

    await act(async () => {
      await result.current.handleBlockSender({ id: "m-503", from_address: "outage@cold.example" });
    });
    expect(result.current.actionFeedback).toEqual({ error: true, message: "Could not block this sender. Try again." });
  });
});
