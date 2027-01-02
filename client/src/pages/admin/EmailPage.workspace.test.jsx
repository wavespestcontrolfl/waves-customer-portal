// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BrowserRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EmailPage from "./EmailPage";
import { clearEmailDrafts } from "../../lib/emailDrafts";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

afterEach(_resetAdminReadCacheForTests);

// Leaving the page sends a held email at once, as at the end of the undo wait.
const skipUndo = () => fireEvent(window, new Event("pagehide"));

vi.mock("../../hooks/useIsMobile", () => ({ default: () => false }));
const a = { id: "mail-a", gmail_thread_id: "thread-a", from_address: "a@example.invalid", subject: "First fixture", body_text: "First fixture body", is_read: true, received_at: new Date().toISOString() };
const b = { ...a, id: "mail-b", gmail_thread_id: "thread-b", from_address: "b@example.invalid", subject: "Second fixture", body_text: "Second fixture body" };
const response = (body, status = 200) => Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
let overrides;
const calls = (suffix) => fetch.mock.calls.filter(([url]) => new URL(url, "https://fixture.invalid").pathname.endsWith(suffix));
function emailRoute(active = true) {
  return <BrowserRouter><Routes><Route path="/admin" element={<Outlet context={{ user: { id: "fixture-workspace-owner", role: "admin" } }} />}>
    <Route path="communications" element={<EmailPage active={active} navigation={{ title: "Communications", sections: [] }} />} />
  </Route></Routes></BrowserRouter>;
}
function mount(active = true) { return render(emailRoute(active)); }
// Trash asks first, in the page; Archive acts at once.
async function pressEmailAction(label) {
  fireEvent.click(screen.getByRole("button", { name: label, exact: true }));
  if (label === "Trash") fireEvent.click(within(await screen.findByRole("dialog", { name: "Confirmation" })).getByRole("button", { name: "Move to Trash" }));
}
async function open(mail = a) {
  fireEvent.click(await screen.findByRole("button", { name: (name) => name.startsWith("Open email:") && name.includes(mail.subject) }));
  return screen.findByRole("textbox", { name: "Reply", exact: true });
}
function visit(id) {
  act(() => { window.history.pushState({}, "", `/admin/communications?id=${id}#tab=email`); window.dispatchEvent(new PopStateEvent("popstate")); });
}
beforeEach(() => {
  clearEmailDrafts(); sessionStorage.clear(); localStorage.clear();
  localStorage.setItem("waves_admin_token", "fixture-token");
  window.history.replaceState({}, "", "/admin/communications#tab=email");
  overrides = new Map();
  vi.stubGlobal("fetch", vi.fn((input, options = {}) => {
    const url = new URL(input, "https://fixture.invalid");
    const override = overrides.get(url.pathname);
    if (override) return override(url, options);
    if (url.pathname.endsWith("/signature")) return response({ signature: "<div>Synthetic signature</div>" });
    if (url.pathname.endsWith("/oauth/status")) return response({ connected: true });
    if (url.pathname.endsWith("/inbox")) return response({ emails: [a, b], total: 2 });
    if (url.pathname.endsWith("/stats")) return response({ total: 2, unread: 0, today: 2, starred: 0, vendor: 0 });
    if (url.pathname.endsWith("/daily-digest")) return response({ total_received: 0 });
    if (url.pathname.endsWith("/blocked")) return response({ blocked: [{ id: "blocked-a", domain: "unwanted.example.invalid", reason: "Fixture block", created_at: a.received_at }] });
    if (url.pathname.includes("/thread/")) return response({ thread: [url.pathname.endsWith("thread-a") ? a : b] });
    if (url.pathname.endsWith("/star")) return response({ is_starred: true });
    if (url.pathname.endsWith("/reclassify")) return response({ classification: { category: "customer_request" } });
    if (url.pathname.endsWith("/ai-draft")) return response({ reply_draft: "Fixture suggestion" });
    if (url.pathname.endsWith("/send")) return response({ success: true, messageId: "fixture-sent" });
    if (/\/(archive|trash|block|blocked-a)$/.test(url.pathname)) return response({ success: true });
    if (url.pathname.includes("/message/")) return response(url.pathname.endsWith(a.id) ? a : b);
    if (url.pathname.endsWith("/customers")) return response({ customers: [] });
    throw new Error(`Unmatched fixture request ${options.method || "GET"} ${url.pathname}`);
  }));
});
afterEach(() => { cleanup(); clearEmailDrafts(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Email workspace feedback and request ownership", () => {
  it.each([200, 503])("distinguishes unavailable connection status from a disconnected Gmail account and retries (%s)", async (status) => {
    overrides.set("/api/admin/email/oauth/status", () => response({ connected: false, error: "Fixture unavailable" }, status));
    mount();
    await screen.findByText("Email connection status is unavailable.");
    expect(screen.queryByRole("button", { name: /Connect Gmail/ })).not.toBeInTheDocument();
    expect(calls("/inbox")).toHaveLength(0);
    overrides.delete("/api/admin/email/oauth/status");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: (name) => name.startsWith("Open email:") && name.includes(a.subject) })).toBeInTheDocument();
    expect(calls("/oauth/status")).toHaveLength(2);
  });

  it("keeps the workspace hidden while a status retry is still pending", async () => {
    let attempts = 0;
    overrides.set("/api/admin/email/oauth/status", () => {
      attempts += 1;
      if (attempts === 1) return response({ connected: true });
      if (attempts === 2) return response({ connected: false, error: "Fixture unavailable" }, 503);
      return new Promise(() => {});
    });
    const view = mount();
    expect(await screen.findByRole("button", { name: (name) => name.startsWith("Open email:") && name.includes(a.subject) })).toBeInTheDocument();
    // Re-activating the page re-checks the connection; this check fails.
    view.rerender(emailRoute(false));
    view.rerender(emailRoute(true));
    await screen.findByText("Email connection status is unavailable.");
    // The retry hangs: the stale connected status must not bring the inbox back.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Loading email…");
    expect(screen.queryByRole("button", { name: (name) => name.startsWith("Open email:") })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New email" })).not.toBeInTheDocument();
    expect(calls("/oauth/status")).toHaveLength(3);
  });

  it("shows a loading inbox and retries a failed search with the same query", async () => {
    let finish;
    overrides.set("/api/admin/email/inbox", () => new Promise((resolve) => { finish = resolve; }));
    mount(); await screen.findByText("Loading inbox…");
    expect(screen.queryByText("No emails found")).not.toBeInTheDocument();
    await act(async () => finish(await response({}, 503)));
    await screen.findByText("The email inbox is unavailable.");
    overrides.set("/api/admin/email/inbox", () => response({}, 503));
    fireEvent.change(screen.getByLabelText("Search emails"), { target: { value: "fixture & notes" } });
    await waitFor(() => expect(calls("/inbox").at(-1)[0]).toContain("search=fixture+%26+notes"));
    overrides.set("/api/admin/email/inbox", () => response({ emails: [], total: 0 }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("No emails found");
    expect(screen.getByLabelText("Search emails")).toHaveValue("fixture & notes");
    expect(calls("/inbox").at(-1)[0]).toContain("search=fixture+%26+notes");
  });

  it("shows unavailable metrics as missing values without inventing zeros", async () => {
    overrides.set("/api/admin/email/stats", () => response({}, 503));
    overrides.set("/api/admin/email/daily-digest", () => response({}, 503));
    mount();
    await screen.findByText("Email counts are unavailable.");
    await screen.findByText("Today's email activity is unavailable.");
    expect(screen.getAllByText("—", { exact: true })).toHaveLength(4);
    expect(screen.getByRole("button", { name: "Spam Hold", exact: true })).toBeInTheDocument();
  });

  it("retries a failed thread without losing the selected reply draft", async () => {
    overrides.set("/api/admin/email/thread/thread-a", () => response({}, 503));
    mount(); const reply = await open();
    fireEvent.change(reply, { target: { value: "Retain this reply" } });
    const feedback = await screen.findByText("The email conversation is unavailable.");
    expect(screen.queryByText("No messages in this conversation.")).not.toBeInTheDocument();
    overrides.delete("/api/admin/email/thread/thread-a");
    fireEvent.click(within(feedback.closest('[role="alert"]')).getByRole("button", { name: "Retry" }));
    await screen.findByText(a.body_text);
    expect(reply).toHaveValue("Retain this reply");
    expect(calls("/thread/thread-a")).toHaveLength(2);
  });

  it("gives Spam Hold its own tab, with how many wait there and its own rows", async () => {
    const held = { ...b, id: "held", subject: "Held by mistake" };
    overrides.set("/api/admin/email/stats", () => response({ total: 2, quarantined: 1 }));
    overrides.set("/api/admin/email/inbox", (url) => response(url.searchParams.get("category") === "quarantine"
      ? { emails: [held], total: 1 } : { emails: [a, b], total: 2 }));
    mount(); await open(a);
    fireEvent.click(await screen.findByRole("button", { name: "Spam Hold (1)" }));
    // The open email came from Inbox, so it closes and never joins the held rows.
    expect(await screen.findByRole("button", { name: /^Open email:.*Held by mistake/ })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Spam Hold" })).toBeInTheDocument();
    expect(screen.queryByText(a.subject)).not.toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).get("id")).toBeNull();
    // An email opened here stays here.
    overrides.set("/api/admin/email/message/held", () => response(held));
    await open(held);
    expect(screen.getByRole("region", { name: "Spam Hold" })).toBeInTheDocument();
    // A linked email opens in Inbox.
    visit(b.id);
    expect(await screen.findByRole("region", { name: "Email inbox" })).toBeInTheDocument();
  });

  it("flags an important email in the list, and changes the mark from the open email", async () => {
    overrides.set("/api/admin/email/inbox", () => response({ total: 2, emails: [{ ...a, label_ids: ["INBOX", "IMPORTANT"] }, b] }));
    overrides.set(`/api/admin/email/message/${a.id}/important`, () => response({ label_ids: ["INBOX"] }));
    mount();
    await open(a);
    expect(screen.getAllByRole("img", { name: "Important" })).toHaveLength(1);
    const button = screen.getByRole("button", { name: "Important" });
    expect(button).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(button);
    expect(await screen.findByText("No longer important.")).toBeInTheDocument();
    expect(JSON.parse(calls("/important").at(-1)[1].body)).toEqual({ important: false });
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("img", { name: "Important" })).not.toBeInTheDocument();
    overrides.set(`/api/admin/email/message/${a.id}/important`, () => response({}, 502));
    fireEvent.click(button);
    expect(await screen.findByText("Could not change Important. Try again.")).toBeInTheDocument();
    expect(button).toHaveAttribute("aria-pressed", "false");
  });

  it("snoozes an open email until the time picked", async () => {
    const path = `/api/admin/email/message/${a.id}/snooze`;
    overrides.set(path, () => response({ snoozed_until: "2099-01-05T13:00:00.000Z" }));
    mount();
    await open(a);
    fireEvent.click(screen.getByRole("button", { name: "Snooze" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Snooze until" })).getByRole("button", { name: /Tomorrow morning/ }));
    expect(await screen.findByText(/^Snoozed until .*8:00 AM\.$/)).toBeInTheDocument();
    expect(JSON.parse(calls("/snooze").at(-1)[1].body).until).toMatch(/^\d{4}-\d{2}-\d{2}T08:00$/);
    expect(screen.queryByRole("region", { name: "Selected email" })).not.toBeInTheDocument();
  });

  it("keeps an email open that could not be snoozed", async () => {
    overrides.set(`/api/admin/email/message/${a.id}/snooze`, () => response({}, 500));
    mount();
    await open(a);
    fireEvent.click(screen.getByText("Snooze"));
    fireEvent.click(await screen.findByText("Tomorrow morning"));
    expect(await screen.findByText("Could not snooze the email. Try again.")).toBeInTheDocument();
  });

  it("brings a snoozed email back to an inbox left open", async () => {
    let back = false;
    overrides.set("/api/admin/email/stats", () => response({ unread: 0, total: 2, snooze_back_in_ms: back ? null : 20 }));
    overrides.set("/api/admin/email/inbox", () => response(back ? { total: 2, emails: [{ ...a, snoozed_until: "2020-01-06T13:00:00.000Z" }, b] } : { total: 1, emails: [b] }));
    mount();
    await screen.findByText(b.subject);
    expect(screen.queryByText("Back from snooze")).not.toBeInTheDocument();
    back = true;
    expect(await screen.findByText("Back from snooze", {}, { timeout: 3000 })).toBeInTheDocument();
  });

  it("keeps the time a snoozed email is back when the search changes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    try {
      const minutes = (count) => act(() => vi.advanceTimersByTimeAsync(count * 60000));
      overrides.set("/api/admin/email/stats", () => response({ unread: 0, total: 2, snooze_back_in_ms: 60 * 60000 }));
      mount();
      await screen.findByText(b.subject);
      await minutes(59);
      const counts = calls("/stats").length;
      fireEvent.change(screen.getByLabelText("Search emails"), { target: { value: "unread" } });
      await minutes(0.5);
      expect(calls("/stats")).toHaveLength(counts);
      await minutes(1);
      expect(calls("/stats").length).toBeGreaterThan(counts);
    } finally { vi.useRealTimers(); }
  });

  it("goes back a page when the last email of the last page leaves it", async () => {
    let onSecond = [b];
    overrides.set("/api/admin/email/inbox", (url) => response(String(url).includes("page=2") ? { total: 50 + onSecond.length, emails: onSecond } : { total: 50 + onSecond.length, emails: [a] }));
    overrides.set(`/api/admin/email/message/${b.id}/snooze`, () => { onSecond = []; return response({ snoozed_until: "2099-01-05T13:00:00.000Z" }); });
    mount();
    await screen.findByText(a.subject);
    fireEvent.click(screen.getByText("Next"));
    await open(b);
    fireEvent.click(screen.getByText("Snooze"));
    fireEvent.click(await screen.findByText("Tomorrow morning"));
    expect(await screen.findByText(a.subject)).toBeInTheDocument();
    expect(screen.queryByText("No emails found")).not.toBeInTheDocument();
  });

  it("says when a snoozed email comes back, and that one is back", async () => {
    overrides.set("/api/admin/email/inbox", () => response({ total: 2, emails: [{ ...a, snoozed_until: "2099-01-05T13:00:00.000Z" }, { ...b, snoozed_until: "2020-01-06T13:00:00.000Z" }] }));
    overrides.set(`/api/admin/email/message/${a.id}/snooze`, () => response({ snoozed_until: null }));
    mount();
    expect(await screen.findByText("Snoozed until Mon, Jan 5, 8:00 AM")).toBeInTheDocument();
    expect(screen.getByText("Back from snooze")).toBeInTheDocument();
    await open(a);
    fireEvent.click(screen.getByRole("button", { name: "Unsnooze" }));
    expect(await screen.findByText("Back in the inbox.")).toBeInTheDocument();
    expect(JSON.parse(calls("/snooze").at(-1)[1].body)).toEqual({ until: null });
  });

  it("shows a sent email nobody answered by who it went to, and dismisses it", async () => {
    const sent = { ...a, is_archived: true, no_reply: true, to_address: "riley@example.invalid", received_at: new Date(Date.now() - 4 * 86400000).toISOString() };
    overrides.set("/api/admin/email/inbox", () => response({ total: 2, emails: [sent, b] }));
    overrides.set(`/api/admin/email/message/${a.id}/no-reply-done`, () => response({ dismissed: true }));
    mount();
    expect(await screen.findByText("Sent 4d ago. No reply yet")).toBeInTheDocument();
    expect(screen.getByText("To: riley@example.invalid")).toBeInTheDocument();
    await open(a);
    expect(screen.queryByRole("button", { name: "Snooze" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(await screen.findByText("Reminder dismissed.")).toBeInTheDocument();
    expect(screen.queryByText("To: riley@example.invalid")).not.toBeInTheDocument();
  });

  it("a search that finds mail we sent shows who it went to", async () => {
    const sent = { ...a, is_archived: true, label_ids: ["SENT"], to_address: "riley@example.invalid" };
    overrides.set("/api/admin/email/inbox", () => response({ total: 2, emails: [sent, b] }));
    mount();
    expect(await screen.findByText("To: riley@example.invalid")).toBeInTheDocument();
  });

  it("shows the time an email came, and its first two files by name", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-29T18:10:00Z") });
    const mail = (id, received_at, attachment_names) => ({ ...a, id, subject: id, received_at, attachment_names });
    overrides.set("/api/admin/email/inbox", () => response({ total: 3, emails: [
      { ...mail("today", "2026-12-29T18:10:00Z", ["one.pdf", "two.pdf", "three.pdf"]), is_read: false },
      mail("late yesterday", "2026-12-29T04:30:00Z", []),
      mail("last year", "2025-12-03T17:00:00Z"),
    ] }));
    try {
      mount();
      const row = (subject) => screen.findByRole("button", { name: (name) => name.startsWith("Open email:") && name.includes(subject) });
      expect(await row("today")).toHaveTextContent(/1:10 PM.*one\.pdf.*two\.pdf\+1$/);
      expect(within(await row("today")).getByLabelText("Unread")).toBeInTheDocument();
      expect(await row("late yesterday")).toHaveTextContent("Dec 28");
      expect(await row("last year")).toHaveTextContent("12/3/25");
    } finally { vi.useRealTimers(); }
  });

  it.each(["waits", "fails"])("locks a reopened conversation while its new read %s", async (outcome) => {
    overrides.set("/api/admin/email/thread/thread-a", () => response({ thread: [{ ...a, likeable: true }] }));
    mount(); await open();
    const like = () => screen.findByRole("button", { name: `Email a thumbs-up to ${a.from_address}` });
    expect(await like()).toBeEnabled();
    await open(b); await screen.findByText(b.body_text);
    overrides.set("/api/admin/email/thread/thread-a", () => (outcome === "waits" ? new Promise(() => {}) : response({}, 503)));
    await open();
    if (outcome === "fails") await screen.findByText("The email conversation is unavailable.");
    expect(await like()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();
    fireEvent.click(await like());
    expect(calls("/like")).toHaveLength(0);
    if (outcome === "waits") return;
    overrides.set("/api/admin/email/thread/thread-a", () => response({ thread: [{ ...a, likeable: true }] }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(async () => expect(await like()).toBeEnabled());
  });

  it("retries a retained message after its channel reactivation refresh fails", async () => {
    const view = mount();
    fireEvent.change(await open(), { target: { value: "Keep the selected reply" } });
    await screen.findByText(a.body_text);
    view.rerender(emailRoute(false));
    overrides.set(`/api/admin/email/message/${a.id}`, () => response({}, 503));
    view.rerender(emailRoute(true));
    await screen.findByText("The linked email is unavailable.");
    const attempts = calls(`/message/${a.id}`).length;
    overrides.delete(`/api/admin/email/message/${a.id}`);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(a.body_text);
    expect(calls(`/message/${a.id}`)).toHaveLength(attempts + 1);
    expect(screen.getByRole("textbox", { name: "Reply", exact: true })).toHaveValue("Keep the selected reply");
  });

  it.each([[-900, true], [300, false]])("brings an opened email's top into view only when it starts above the screen (top %s)", async (top, expected) => {
    const scrolled = [];
    const rect = Element.prototype.getBoundingClientRect;
    Element.prototype.scrollIntoView = function scrollIntoView(options) { scrolled.push(`${this.getAttribute("aria-label")} ${options?.block}`); };
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function boundingRect() {
      return this.getAttribute("aria-label") === "Selected email" ? { top, bottom: top + 400, left: 0, right: 390, width: 390, height: 400, x: 0, y: top } : rect.call(this);
    });
    try {
      mount(); await open();
      expect(scrolled.includes("Selected email start")).toBe(expected);
    } finally { delete Element.prototype.scrollIntoView; }
  });

  it("folds messages before the last one received, and shows our answer under it", async () => {
    const mail = (n, extra) => ({ ...a, id: `mail-${n}`, body_text: `Fixture body ${n}`, ...extra });
    overrides.set("/api/admin/email/thread/thread-a", () => response({ thread: [mail(1), mail(2, { label_ids: ["SENT"] }), a, mail(4, { label_ids: ["SENT"] })] }));
    mount(); await open();
    const history = within(screen.getByRole("region", { name: "Email history" }));
    expect(await history.findByText("Fixture body 4")).toBeInTheDocument();
    expect(history.getByText(a.body_text)).toBeInTheDocument();
    expect(history.queryByText("Fixture body 1")).not.toBeInTheDocument();
    fireEvent.click(history.getByRole("button", { name: "2 earlier messages" }));
    expect(history.getByText("Fixture body 1")).toBeInTheDocument();
  });

  it("keeps the email an opened reaction is on in view", async () => {
    const sent = (id, extra) => ({ ...a, id, body_text: `Fixture ${id}`, label_ids: ["SENT"], ...extra });
    overrides.set("/api/admin/email/thread/thread-a", () => response({ thread: [sent("older"), sent("liked", { reactions: [{ id: a.id, emoji: "👍", name: "Pat", at: a.received_at }] }), sent("follow-up")] }));
    mount(); await open();
    const history = within(screen.getByRole("region", { name: "Email history" }));
    expect(await history.findByText("Fixture liked")).toBeInTheDocument();
    expect(history.getByText("Fixture follow-up")).toBeInTheDocument();
    expect(history.queryByText("Fixture older")).not.toBeInTheDocument();
  });

  it("shows a website form's inquiry, which our site mails to itself, above our later answers", async () => {
    const ours = (id, to) => ({ ...a, id, body_text: `Fixture ${id}`, from_address: "contact@waves.invalid", to_address: to, label_ids: ["SENT"] });
    const opened = ours(a.id, "a@example.invalid");
    overrides.set("/api/admin/email/thread/thread-a", () => response({ thread: [ours("form", "Waves <Contact@waves.invalid>"), ours("answer", "a@example.invalid"), opened] }));
    mount(); await open();
    const history = within(screen.getByRole("region", { name: "Email history" }));
    expect(await history.findByText("Fixture answer")).toBeInTheDocument();
    expect(history.getByText("Fixture form")).toBeInTheDocument();
  });

  it("counts sent mail saved without its recipients as ours, so the email it answers stays in view", async () => {
    const unknown = (id) => ({ ...a, id, body_text: `Fixture ${id}`, from_address: "contact@waves.invalid", to_address: null, label_ids: ["SENT"] });
    overrides.set("/api/admin/email/thread/thread-a", () => response({ thread: [{ ...a, id: "question", body_text: "Fixture question" }, unknown("answer"), unknown(a.id)] }));
    mount(); await open();
    const history = within(screen.getByRole("region", { name: "Email history" }));
    expect(await history.findByText("Fixture answer")).toBeInTheDocument();
    expect(history.getByText("Fixture question")).toBeInTheDocument();
  });

  it("keeps the activity error and its retry on every section while an email is open", async () => {
    overrides.set("/api/admin/email/stats", () => response({}, 503));
    mount(); await open();
    const activity = () => screen.getByText("Email activity").closest("details");
    await screen.findByText("Email counts are unavailable.");
    expect(activity()).not.toHaveClass("max-xl:hidden");
    fireEvent.click(screen.getByRole("button", { name: "Blocked" }));
    expect(activity()).not.toHaveClass("max-xl:hidden");
  });

  it("hides Email activity behind an open email on small screens, only in the inbox", async () => {
    mount(); await open();
    const activity = () => screen.getByText("Email activity").closest("details");
    expect(activity()).toHaveClass("max-xl:hidden");
    fireEvent.click(screen.getByRole("button", { name: "Blocked" }));
    expect(activity()).not.toHaveClass("max-xl:hidden");
  });

  it("returns to the inbox when a retained message cannot be refreshed", async () => {
    const view = mount();
    fireEvent.change(await open(), { target: { value: "Keep this reply" } });
    view.rerender(emailRoute(false));
    overrides.set(`/api/admin/email/message/${a.id}`, () => response({}, 404));
    view.rerender(emailRoute(true));
    await screen.findByText("The linked email is unavailable.");
    fireEvent.click(screen.getByRole("button", { name: "Back", exact: true }));
    await waitFor(() => expect(window.location.search).toBe(""));
    await waitFor(() => expect(screen.queryByText("The linked email is unavailable.")).not.toBeInTheDocument());
    expect(await open(b)).toHaveValue("");
    expect(await open(a)).toHaveValue("Keep this reply");
  });

  it("retries an unavailable linked message and preserves the previous message's draft", async () => {
    mount(); fireEvent.change(await open(), { target: { value: "Draft for the first message" } });
    overrides.set(`/api/admin/email/message/${b.id}`, () => response({}, 404));
    visit(b.id); await screen.findByText("The linked email is unavailable.");
    expect(screen.queryByRole("textbox", { name: "Reply" })).not.toBeInTheDocument();
    overrides.delete(`/api/admin/email/message/${b.id}`);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(b.body_text);
    expect(await open(a)).toHaveValue("Draft for the first message");
  });

  it("discards a late thread response after the operator opens another email", async () => {
    let finish;
    overrides.set("/api/admin/email/thread/thread-a", () => new Promise((resolve) => { finish = resolve; }));
    mount(); await open(a); await open(b);
    await screen.findByText(b.body_text);
    await act(async () => finish(await response({ thread: [a] })));
    expect(screen.queryByText(a.body_text)).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: b.subject })).toBeInTheDocument();
  });

  it.each(["reply", "read"])("keeps the current conversation loading when an earlier %s finishes", async (action) => {
    let finishAction, finishThread;
    const endpoint = action === "reply" ? "/api/admin/email/send" : `/api/admin/email/message/${a.id}/read`;
    overrides.set(endpoint, () => new Promise((resolve) => { finishAction = resolve; }));
    if (action === "read") {
      overrides.set("/api/admin/email/inbox", () => response({ emails: [{ ...a, is_read: false }, b], total: 2 }));
    }
    overrides.set("/api/admin/email/thread/thread-b", () => new Promise((resolve) => { finishThread = resolve; }));
    mount();
    const reply = await open(a);
    if (action === "reply") {
      await screen.findByText(a.body_text);
      fireEvent.change(reply, { target: { value: "Reply to the first email" } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      skipUndo();
    }
    await open(b);
    await screen.findByText("Loading conversation…");
    await act(async () => finishAction(await response({ success: true, is_read: true })));
    await act(async () => finishThread(await response({ thread: [b] })));
    expect(await screen.findByText(b.body_text)).toBeInTheDocument();
    expect(screen.queryByText("Loading conversation…")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("");
  });

  it("keeps a linked message error after the previous conversation finishes loading", async () => {
    let finish;
    overrides.set("/api/admin/email/thread/thread-a", () => new Promise((resolve) => { finish = resolve; }));
    overrides.set(`/api/admin/email/message/${b.id}`, () => response({}, 404));
    window.history.replaceState({}, "", `/admin/communications?id=${a.id}#tab=email`);
    mount();
    await screen.findByRole("textbox", { name: "Reply" });
    visit(b.id);
    await screen.findByText("The linked email is unavailable.");
    await act(async () => finish(await response({ thread: [a] })));
    expect(screen.getByText("The linked email is unavailable.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it.each(["Archive", "Trash"])("retains the message and draft after a failed %s, guards a repeated action, and removes it after success", async (label) => {
    const endpoint = `/api/admin/email/message/${a.id}/${label.toLowerCase()}`;
    let finish;
    overrides.set(endpoint, () => new Promise((resolve) => { finish = resolve; }));
    mount(); fireEvent.change(await open(), { target: { value: "Retained reply" } });
    const button = screen.getByRole("button", { name: label, exact: true });
    await pressEmailAction(label);
    await waitFor(() => expect(button).toBeDisabled()); fireEvent.click(button);
    expect(calls(endpoint)).toHaveLength(1);
    await act(async () => finish(await response({}, 503)));
    await screen.findByText(label === "Archive" ? "Could not archive the email. Try again." : "Could not move the email to trash. Try again.");
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("Retained reply");
    overrides.delete(endpoint);
    await pressEmailAction(label);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Reply" })).not.toBeInTheDocument());
    expect(window.location.search).not.toContain("id=");
  });

  it("shows the label picker once the label list loads, and posts the picked label", async () => {
    mount(); await open();
    fireEvent.click(screen.getByRole("button", { name: "Label" }));
    expect(screen.queryByRole("group", { name: "Labels" })).not.toBeInTheDocument();
    cleanup();
    overrides.set("/api/admin/email/reclassify-options", () => response({ categories: ["lead_inquiry", "spam"] }));
    const posts = [];
    overrides.set(`/api/admin/email/message/${a.id}/reclassify`, (url, options) => { posts.push(options.body); return response({ classification: { category: "spam" } }); });
    mount(); await open();
    fireEvent.click(screen.getByRole("button", { name: "Label" }));
    fireEvent.click(within(await screen.findByRole("group", { name: "Labels" })).getByRole("button", { name: "Spam" }));
    await screen.findByText("Email reclassified.");
    expect(posts).toEqual([JSON.stringify({ classification: "spam" })]);
  });

  it("keeps the star and classification unchanged after rejected actions", async () => {
    overrides.set(`/api/admin/email/message/${a.id}/star`, () => response({}, 503));
    overrides.set(`/api/admin/email/message/${a.id}/reclassify`, () => response({}, 503));
    mount(); await open();
    fireEvent.click(screen.getByRole("button", { name: `Star ${a.subject}` }));
    await screen.findByText("Could not update the star. Try again.");
    expect(screen.getByRole("button", { name: `Star ${a.subject}` })).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "Label" }));
    fireEvent.click(screen.getByRole("button", { name: "Let AI choose" }));
    await screen.findByText("Could not reclassify the email. Try again.");
    expect(screen.queryByText("AI classification:")).not.toBeInTheDocument();
  });

  it("preserves blocked senders and the entered address after failed writes", async () => {
    overrides.set("/api/admin/email/block", () => response({}, 503));
    overrides.set("/api/admin/email/blocked/blocked-a", () => response({}, 503));
    mount(); fireEvent.click(await screen.findByRole("button", { name: "Blocked", exact: true }));
    await screen.findByText("unwanted.example.invalid");
    fireEvent.change(screen.getByLabelText("Domain or email to block"), { target: { value: "Other@Example.invalid" } });
    fireEvent.click(screen.getByRole("button", { name: "Block", exact: true }));
    await screen.findByText("Could not block the sender. Try again.");
    expect(screen.getByLabelText("Domain or email to block")).toHaveValue("Other@Example.invalid");
    expect(JSON.parse(calls("/block")[0][1].body)).toEqual({ email_address: "other@example.invalid", domain: null, reason: "Manual block from admin portal" });
    fireEvent.click(screen.getByRole("button", { name: "Unblock" }));
    await screen.findByText("Could not unblock the sender. Try again.");
    expect(screen.getByText("unwanted.example.invalid")).toBeInTheDocument();
  });

  it("retains an unconfirmed new email and clears only a confirmed send", async () => {
    overrides.set("/api/admin/email/send", () => response({ success: false }));
    mount(); fireEvent.click(await screen.findByRole("button", { name: "New email" }));
    const dialog = screen.getByRole("dialog", { name: "New email" });
    fireEvent.change(within(dialog).getByLabelText("To *"), { target: { value: "recipient@example.invalid" } });
    fireEvent.change(within(dialog).getByLabelText("Message *"), { target: { value: "Unconfirmed fixture email" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    await within(dialog).findByText("Email send was not confirmed. Your draft is still here.");
    expect(within(dialog).getByLabelText("Message *")).toHaveValue("Unconfirmed fixture email");
    expect(within(dialog).getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    expect(calls("/send")).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "I checked Sent: it was not sent" }));
    overrides.delete("/api/admin/email/send");
    fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Email sent."));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New email" }));
    expect(screen.getByLabelText("Message *")).toHaveValue("");
    expect(screen.queryByText("Email sent.")).not.toBeInTheDocument();
  });

  it.each(["compose", "reply"].flatMap(kind => ["sent", "not_sent"].map(outcome => [kind, outcome])))
    ("clears %s feedback after a successful %s verdict", async (kind, outcome) => {
      overrides.set("/api/admin/email/send", () => response({}, 503));
      mount();
      if (kind === "compose") {
        fireEvent.click(await screen.findByRole("button", { name: "New email", exact: true }));
        fireEvent.change(screen.getByLabelText("To *"), { target: { value: "fixture@example.invalid" } });
      } else await open();
      const field = kind === "compose" ? screen.getByLabelText("Message *") : screen.getByRole("textbox", { name: "Reply", exact: true });
      fireEvent.change(field, { target: { value: "Recovery fixture" } });
      fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
      skipUndo();
      const feedback = `${kind === "compose" ? "Email" : "Reply"} send was not confirmed. Your draft is still here.`;
      await screen.findByText(feedback);
      fireEvent.click(screen.getByRole("button", { name: `I checked Sent: it was ${outcome === "sent" ? "sent" : "not sent"}`, exact: true }));
      expect(screen.queryByText(feedback)).not.toBeInTheDocument();
      expect(field).toHaveValue(outcome === "sent" ? "" : "Recovery fixture");
      expect(calls("/send")).toHaveLength(1);
    });

  it("keeps a failed reply and its feedback scoped to the original message while browsing", async () => {
    let finish;
    overrides.set("/api/admin/email/send", () => new Promise((resolve) => { finish = resolve; }));
    mount(); fireEvent.change(await open(a), { target: { value: "Pending first reply" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    skipUndo();
    await open(b);
    await act(async () => finish(await response({}, 503)));
    expect(screen.queryByText("Reply send was not confirmed. Your draft is still here.")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("");
    expect(await open(a)).toHaveValue("Pending first reply");
    expect(screen.getByText("Reply send was not confirmed. Your draft is still here.")).toBeInTheDocument();
  });
  it.each([{ error: "Fixture provider unavailable" }, {}, { reply_draft: " " }])("reports an unusable AI draft without losing the reply (%j)", async (payload) => {
    overrides.set(`/api/admin/email/message/${a.id}/ai-draft`, () => response(payload));
    mount(); const reply = await open(a);
    fireEvent.change(reply, { target: { value: "Keep my original reply" } });
    fireEvent.focus(reply);
    fireEvent.click(screen.getByRole("button", { name: "AI draft" }));
    await screen.findByText("Could not create an AI draft. Your text is still here.");
    expect(reply).toHaveValue("Keep my original reply");
    expect(screen.getByRole("button", { name: "AI draft" })).toBeEnabled();
  });

  it("reports the Gmail filter warning after the blocklist write succeeds", async () => {
    const warning = "Blocklist saved; Gmail filter unavailable. Messages may stay visible in Gmail.";
    overrides.set("/api/admin/email/block", () => response({ id: "new-block", warning }));
    mount(); fireEvent.click(await screen.findByRole("button", { name: "Blocked", exact: true }));
    await screen.findByText("unwanted.example.invalid");
    fireEvent.change(screen.getByLabelText("Domain or email to block"), { target: { value: "example.invalid" } });
    fireEvent.click(screen.getByRole("button", { name: "Block", exact: true }));
    expect(await screen.findByText(warning)).toBeInTheDocument();
    expect(screen.queryByText("Sender blocked.")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Domain or email to block")).toHaveValue("");
    await waitFor(() => expect(calls("/blocked")).toHaveLength(2));
  });

  it.each([200, 503])("ignores a linked-message result before route effects clean up (%s)", async (status) => {
    let finish;
    overrides.set(`/api/admin/email/message/${a.id}`, () => new Promise((resolve) => { finish = resolve; }));
    window.history.replaceState({}, "", `/admin/communications?id=${a.id}#tab=email`);
    mount();
    const other = await screen.findByRole("button", { name: (name) => name.startsWith("Open email:") && name.includes(b.subject) });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    // Batch selection with the old completion so passive cleanup cannot win the race for us.
    await act(async () => {
      fireEvent.click(other);
      finish(await response(a, status));
      await Promise.resolve(); await Promise.resolve();
    });
    await screen.findByText(b.body_text);
    expect(screen.getByRole("heading", { name: b.subject })).toBeInTheDocument();
    expect(screen.queryByText("The linked email is unavailable.")).not.toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).get("id")).toBe(b.id);
  });

  it("ignores a mark-read failure from a previous conversation", async () => {
    let finish;
    overrides.set("/api/admin/email/inbox", () => response({ emails: [{ ...a, is_read: false }, b], total: 2 }));
    overrides.set(`/api/admin/email/message/${a.id}/read`, () => new Promise((resolve) => { finish = resolve; }));
    mount(); await open(a); await open(b);
    await act(async () => finish(await response({}, 503)));
    expect(await screen.findByText(b.body_text)).toBeInTheDocument();
    expect(screen.queryByText("The email could not be marked as read.")).not.toBeInTheDocument();
  });

  it("clears failed compose feedback after editing and discarding the draft", async () => {
    overrides.set("/api/admin/email/send", () => response({ success: false }));
    mount(); fireEvent.click(await screen.findByRole("button", { name: "New email" }));
    const dialog = screen.getByRole("dialog", { name: "New email" });
    const message = within(dialog).getByLabelText("Message *");
    fireEvent.change(within(dialog).getByLabelText("To *"), { target: { value: "recipient@example.invalid" } });
    fireEvent.change(message, { target: { value: "First draft" } });
    const send = within(dialog).getByRole("button", { name: "Send", exact: true });
    const failure = "Email send was not confirmed. Your draft is still here.";
    fireEvent.click(send); skipUndo(); await within(dialog).findByText(failure);
    fireEvent.change(message, { target: { value: "Revised draft" } });
    expect(screen.queryByText(failure)).not.toBeInTheDocument();
    expect(send).toBeDisabled();
    expect(calls("/send")).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "I checked Sent: it was not sent" }));
    fireEvent.click(send); skipUndo(); await within(dialog).findByText(failure);
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    expect(screen.queryByText(failure)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New email" }));
    expect(screen.getByLabelText("Message *")).toHaveValue("");
    expect(screen.queryByText(failure)).not.toBeInTheDocument();
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "I checked Sent: it was not sent" })).toBeInTheDocument();
    expect(calls("/send")).toHaveLength(2);
  });


  it("collapses the selected row while its conversation is unavailable", async () => {
    const view = mount(); await open();
    expect(screen.getByRole("button", { expanded: true })).toHaveAttribute("aria-controls", `email-conversation-${a.id}`);
    view.rerender(emailRoute(false));
    overrides.set(`/api/admin/email/message/${a.id}`, () => response({}, 503));
    view.rerender(emailRoute(true));
    await screen.findByText("The linked email is unavailable.");
    expect(screen.queryByRole("button", { expanded: true })).not.toBeInTheDocument();
    const row = screen.getByRole("button", { name: (name) => name.startsWith("Open email:") && name.includes(a.subject) });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(row).not.toHaveAttribute("aria-controls");
  });

  it("says a reply sent behind newer edits left those edits unsent, until the draft changes again", async () => {
    let finish;
    overrides.set("/api/admin/email/send", () => new Promise((resolve) => { finish = resolve; }));
    mount(); const reply = await open(a);
    fireEvent.change(reply, { target: { value: "Submitted snapshot" } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    fireEvent.change(reply, { target: { value: "Newer unsent edit" } });
    await act(async () => finish(await response({ success: true, messageId: "fixture-sent" })));
    expect(await screen.findByText("Reply sent. Your newer edits are still here.")).toBeInTheDocument();
    expect(reply).toHaveValue("Newer unsent edit");
    fireEvent.change(reply, { target: { value: "Newer unsent edit, revised" } });
    expect(screen.queryByText(/Reply sent/)).not.toBeInTheDocument();
  });

  it("says a reply typed during the post-send thread refresh is still unsent", async () => {
    let finishRefresh, threadCalls = 0;
    overrides.set(`/api/admin/email/thread/${a.gmail_thread_id}`, () => ++threadCalls === 1 ? response({ thread: [a] }) : new Promise((resolve) => { finishRefresh = resolve; }));
    mount(); const reply = await open(a);
    fireEvent.change(reply, { target: { value: "Submitted snapshot" } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    await waitFor(() => expect(finishRefresh).toBeDefined());
    expect(reply).toHaveValue("");
    fireEvent.change(reply, { target: { value: "Typed during refresh" } });
    await act(async () => finishRefresh(await response({ thread: [a] })));
    expect(await screen.findByText("Reply sent. Your newer edits are still here.")).toBeInTheDocument();
    expect(reply).toHaveValue("Typed during refresh");
  });

  it("clears a plain sent banner when a new reply is started in the same conversation", async () => {
    mount(); const reply = await open(a);
    fireEvent.change(reply, { target: { value: "First reply" } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    await screen.findByText("Reply sent.");
    expect(reply).toHaveValue("");
    fireEvent.change(reply, { target: { value: "Second reply" } });
    expect(screen.queryByText("Reply sent.")).not.toBeInTheDocument();
  });

  it("keeps the composer open with newer edits and labels the earlier send as the one delivered", async () => {
    let finish;
    overrides.set("/api/admin/email/send", () => new Promise((resolve) => { finish = resolve; }));
    mount(); fireEvent.click(await screen.findByRole("button", { name: "New email" }));
    const dialog = screen.getByRole("dialog", { name: "New email" });
    fireEvent.change(within(dialog).getByLabelText("To *"), { target: { value: "recipient@example.invalid" } });
    fireEvent.change(within(dialog).getByLabelText("Message *"), { target: { value: "Submitted compose" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    fireEvent.change(within(dialog).getByLabelText("Message *"), { target: { value: "Newer compose edit" } });
    await act(async () => finish(await response({ success: true, messageId: "fixture-sent" })));
    expect(await within(dialog).findByText("Email sent. Your newer edits are still here.")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Message *")).toHaveValue("Newer compose edit");
    expect(within(dialog).getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  });

  it("clears a mark-as-read failure once the operator opens another message or retries", async () => {
    overrides.set("/api/admin/email/inbox", () => response({ emails: [{ ...a, is_read: false }, b], total: 2 }));
    overrides.set(`/api/admin/email/message/${a.id}/read`, () => response({}, 503));
    mount(); await open(a);
    await screen.findByText("The email could not be marked as read.");
    await open(b);
    await waitFor(() => expect(screen.queryByText("The email could not be marked as read.")).not.toBeInTheDocument());
    await open(a);
    await screen.findByText("The email could not be marked as read.");
    overrides.delete(`/api/admin/email/message/${a.id}/read`);
    await open(a);
    await waitFor(() => expect(screen.queryByText("The email could not be marked as read.")).not.toBeInTheDocument());
  });

  it("says so when Google did not connect the mailbox", async () => {
    window.history.replaceState({}, "", "/admin/communications?gmailOAuth=error#tab=email");
    overrides.set("/api/admin/email/oauth/status", () => response({ connected: false }));
    mount();
    expect(await screen.findByText("Gmail was not connected. Try again.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect Gmail account" })).toBeEnabled();
  });

  it("offers Archive only for mail that is not archived", async () => {
    overrides.set("/api/admin/email/inbox", () => response({ emails: [a, { ...b, is_archived: true }], total: 2 }));
    mount(); await open(a);
    expect(screen.getByRole("button", { name: "Archive" })).toBeInTheDocument();
    await open(b);
    expect(screen.queryByRole("button", { name: "Archive" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Trash" })).toBeInTheDocument();
  });

  it("clears an attachment failure when a later download succeeds", async () => {
    const attachment = { id: "att-1", gmail_attachment_id: "gatt-1", filename: "fixture.pdf", size_bytes: 1024 };
    overrides.set(`/api/admin/email/thread/${a.gmail_thread_id}`, () => response({ thread: [{ ...a, attachments: [attachment] }] }));
    const download = `/api/admin/email/message/${a.id}/attachment/${attachment.gmail_attachment_id}`;
    overrides.set(download, () => response({}, 503));
    URL.createObjectURL = () => "blob:fixture"; URL.revokeObjectURL = () => {};
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    mount(); await open(a);
    const file = await screen.findByRole("button", { name: /fixture\.pdf/ });
    fireEvent.click(file);
    await screen.findByText("Could not download the attachment. Try again.");
    overrides.set(download, () => Promise.resolve({ ok: true, status: 200, blob: async () => new Blob(["fixture"]) }));
    fireEvent.click(file);
    await waitFor(() => expect(screen.queryByText("Could not download the attachment. Try again.")).not.toBeInTheDocument());
    expect(calls(`/attachment/${attachment.gmail_attachment_id}`)).toHaveLength(2);
  });

  it("collapses Email activity by default on phones (<768px) and keeps HTML email iframe legible on a light paper surface", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    overrides.set(`/api/admin/email/thread/${a.gmail_thread_id}`, () => response({
      thread: [{ ...a, body_html: "<p>Fixture HTML message</p>", body_text: null }],
    }));
    try {
      mount();
      const summary = await screen.findByText("Email activity");
      expect(summary.closest("details")).not.toHaveAttribute("open");
      expect(screen.getByText(/0 unread · 2 today/)).toBeInTheDocument();

      await open(a);
      const frame = await screen.findByTitle("Email body");
      expect(frame.getAttribute("srcdoc")).toContain("background: Canvas; color: CanvasText");
      expect(frame.getAttribute("srcdoc")).toContain("color-scheme: light");
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it("auto-expands Email activity on phones when stats or daily digest fail to load", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    overrides.set("/api/admin/email/stats", () => response({}, 503));
    overrides.set("/api/admin/email/daily-digest", () => response({}, 503));
    try {
      mount();
      await screen.findByText("Email counts are unavailable.");
      await screen.findByText("Today's email activity is unavailable.");
      const summary = screen.getByText("Email activity");
      expect(summary.closest("details")).toHaveAttribute("open");
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});

describe("Email actions that can drop mail ask first", () => {
  const question = () => screen.findByRole("dialog", { name: "Confirmation" });
  const noQuestion = () => waitFor(() => expect(screen.queryByRole("dialog", { name: "Confirmation" })).not.toBeInTheDocument());

  it("moves an email to Trash only after Move to Trash; Cancel sends nothing", async () => {
    mount(); await open(a);
    fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    const asked = await question();
    expect(within(asked).getByText("Move this email to Trash? Gmail deletes Trash for good after 30 days.")).toBeInTheDocument();
    fireEvent.click(within(asked).getByRole("button", { name: "Cancel" }));
    await noQuestion();
    expect(calls(`/message/${a.id}/trash`)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    fireEvent.click(within(await question()).getByRole("button", { name: "Move to Trash" }));
    await waitFor(() => expect(calls(`/message/${a.id}/trash`)).toHaveLength(1));
  });

  it("blocks a sender only after Block sender, and the question names the address", async () => {
    mount(); await open(a);
    fireEvent.click(screen.getByRole("button", { name: "Block" }));
    const asked = await question();
    expect(within(asked).getByText(`Block ${a.from_address}? Future emails from this sender go to Trash.`)).toBeInTheDocument();
    expect(calls("/block")).toHaveLength(0);
    fireEvent.click(within(asked).getByRole("button", { name: "Block sender" }));
    await waitFor(() => expect(calls("/block")).toHaveLength(1));
    expect(JSON.parse(calls("/block")[0][1].body)).toMatchObject({ email_address: a.from_address, domain: null });
  });

  it("leaving the Email tab dismisses an open question, and coming back does not restore it", async () => {
    const view = mount(); await open(a);
    fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    await question();
    view.rerender(emailRoute(false));
    await noQuestion();
    view.rerender(emailRoute(true));
    expect(screen.queryByRole("dialog", { name: "Confirmation" })).not.toBeInTheDocument();
    expect(calls(`/message/${a.id}/trash`)).toHaveLength(0);
  });
});
