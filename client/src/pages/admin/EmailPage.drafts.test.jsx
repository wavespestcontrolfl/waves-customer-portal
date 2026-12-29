// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { BrowserRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EmailPage from "./EmailPage";
import { clearEmailDrafts } from "../../lib/emailDrafts";
import useEmailEditor from "./email/useEmailEditor";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

afterEach(_resetAdminReadCacheForTests);

// Leaving the page sends a held email at once, as at the end of the undo wait.
const skipUndo = () => fireEvent(window, new Event("pagehide"));

vi.mock("../../hooks/useIsMobile", () => ({ default: () => false }));
const a = { id: "00000000-0000-4000-8000-000000000001", gmail_thread_id: "thread-a", from_address: "a@example.invalid", subject: "First fixture message", is_read: true, received_at: new Date().toISOString(), body_text: "First fixture body" };
const b = { ...a, id: "00000000-0000-4000-8000-000000000002", gmail_thread_id: "thread-b", from_address: "b@example.invalid", subject: "Second fixture message", body_text: "Second fixture body" };
let sendResponse;
let draftResponse;
let messageResponse;
let actionResponse;
let loadResponses;
let inbox;
const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
beforeEach(() => {
  clearEmailDrafts(); sessionStorage.clear(); localStorage.setItem("waves_admin_token", "fixture-token");
  window.history.replaceState({}, "", "/admin/communications#tab=email");
  inbox = [a, b]; sendResponse = null; draftResponse = null; messageResponse = null; actionResponse = null;
  loadResponses = {};
  vi.spyOn(window, "alert").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (input, options = {}) => {
    const url = new URL(input, "https://fixture.invalid");
    const loadResponse = loadResponses[url.pathname.split("/").at(-1)];
    if (loadResponse) return loadResponse();
    if (url.pathname.endsWith("/signature")) return response({ signature: "<div>Synthetic signature</div>" });
    if (url.pathname.endsWith("/oauth/status")) return response({ connected: true });
    if (url.pathname.endsWith("/inbox")) return response({ emails: inbox, total: inbox.length });
    if (url.pathname.endsWith("/send")) return sendResponse ? sendResponse(options) : response({ success: true, messageId: "synthetic-gmail-id", status: "provider_accepted" });
    if (url.pathname.endsWith("/ai-draft")) return draftResponse ? draftResponse() : response({ reply_draft: "Synthetic AI suggestion" });
    if (url.pathname.includes("/thread/")) return response({ thread: [url.pathname.endsWith("thread-a") ? a : b] });
    if (url.pathname.endsWith("/star")) return response({ is_starred: true });
    if (/\/(archive|trash)$/.test(url.pathname)) return actionResponse ? actionResponse() : response({ success: true });
    if (url.pathname.endsWith("/reclassify")) return response({ classification: { category: "customer", summary: "Synthetic classification detail" } });
    if (url.pathname.includes("/message/")) return messageResponse ? messageResponse(url) : response(url.pathname.endsWith(a.id) ? a : b);
    if (url.pathname.endsWith("/stats")) return response({ total: inbox.length, unread: 0 });
    if (url.pathname.endsWith("/daily-digest")) return response({ total_received: 0 });
    if (url.pathname.endsWith("/blocked")) return response({ blocked: [] });
    if (url.pathname.endsWith("/customers")) return response({ customers: [] });
    throw new Error(`Unmatched fixture request ${options.method || "GET"} ${url.pathname}`);
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function emailRoute(active = true, userId = "fixture-owner") {
  return <BrowserRouter><Routes><Route path="/admin" element={<Outlet context={{ user: { id: userId, role: "admin" } }} />}>
    <Route path="communications" element={<EmailPage active={active} navigation={{ title: "Communications", sections: [] }} />} />
  </Route></Routes></BrowserRouter>;
}
function mount(userId = "fixture-owner") { return render(emailRoute(true, userId)); }
// The box shows its buttons once it is tapped.
const tapBox = (name = "Reply") => fireEvent.focus(screen.getByRole("textbox", { name: new RegExp(`^${name}`) }));
async function compose() {
  fireEvent.click(await screen.findByRole("button", { name: "New email" }));
  const dialog = screen.getByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("To *"), { target: { value: "recipient@example.invalid" } });
  fireEvent.change(within(dialog).getByLabelText("Subject"), { target: { value: "Synthetic subject" } });
  fireEvent.change(within(dialog).getByLabelText("Message *"), { target: { value: "Unsent compose text" } });
  tapBox("Message");
  return dialog;
}
// Trash asks first, in the page; Archive acts at once.
async function pressEmailAction(label) {
  fireEvent.click(screen.getByRole("button", { name: label, exact: true }));
  if (label === "Trash") fireEvent.click(within(await screen.findByRole("dialog", { name: "Confirmation" })).getByRole("button", { name: "Move to Trash" }));
}
async function open(message) {
  fireEvent.click(await screen.findByRole("button", { name: (name) => name.startsWith("Open email:") && name.includes(message.subject) }));
  return screen.findByRole("textbox", { name: "Reply" });
}

describe("Email draft and navigation preservation", () => {
  it("distinguishes same-subject inbox rows by sender and unread state", async () => {
    inbox = [{ ...a, is_read: false }, { ...b, subject: a.subject }];
    mount();
    const rows = await screen.findAllByRole("button", { name: /^Open email:/ });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAccessibleName(/a@example.invalid/);
    expect(rows[0]).toHaveAccessibleName(/Unread/);
    expect(rows[1]).toHaveAccessibleName(/b@example.invalid/);
  });

  it("retains Gmail acceptance when refreshing the inbox throws, without permitting another send", async () => {
    const { result } = renderHook(() => useEmailEditor("fixture-owner"));
    act(() => result.current.setComposeForm(() => ({ to: "fixture@example.invalid", subject: "Fixture", body: "Submitted" })));
    await act(async () => skipUndo(result.current.handleComposeSend(async () => { throw new Error("Refresh failed"); })));
    expect(result.current.sendFeedback.compose).toMatchObject({ error: true, message: "Gmail accepted the email. The inbox could not refresh; do not resend it." });
    expect(result.current.sendAttempts.compose).toMatchObject({ status: "provider_accepted", messageId: "synthetic-gmail-id" });
    expect(result.current.composeForm.body).toBe("");
    act(() => result.current.setComposeForm(() => ({ to: "fixture@example.invalid", subject: "Fixture", body: "Submitted" })));
    await act(async () => skipUndo(result.current.handleComposeSend(vi.fn())));
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/send"))).toHaveLength(1);
  });
  it.each(["typed", "transport", "legacy-503", "unreadable", "missing-id"])("keeps an uncertain %s send locked after remount until an explicit Sent-folder verdict", async (failure) => {
    sendResponse = () => {
      if (failure === "transport") return Promise.reject(new Error("Connection lost"));
      if (failure === "unreadable") return { ok: true, json: async () => { throw new Error("Truncated response"); } };
      if (failure === "legacy-503") return response({ error: "Unavailable" }, 503);
      if (failure === "missing-id") return response({ success: true });
      return response({ status: "outcome_unknown" }, 202);
    };
    const view = mount(); const dialog = await compose();
    fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    await screen.findByText(/Email outcome unknown/);
    view.unmount(); mount(); fireEvent.click(await screen.findByRole("button", { name: "Resume draft" }));
    const send = within(screen.getByRole("dialog")).getByRole("button", { name: "Send", exact: true });
    expect(send).toBeDisabled(); fireEvent.click(send);
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/send"))).toHaveLength(1);
    expect(window.alert).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "I checked Sent: it was not sent" }));
    expect(send).toBeEnabled();
    expect(screen.getByLabelText("Message *")).toHaveValue("Unsent compose text");
  });

  it("locks an uncertain reply, preserves newer edits on reconciliation, and does not lock another thread", async () => {
    sendResponse = () => response({ status: "outcome_unknown" }, 202);
    const view = mount(); const reply = await open(a);
    fireEvent.change(reply, { target: { value: "Submitted reply" } });
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    skipUndo();
    await screen.findByText(/Email outcome unknown/);
    view.unmount(); mount();
    const recovered = await screen.findByRole("textbox", { name: "Reply" });
    fireEvent.change(recovered, { target: { value: "New unsent edit" } });
    expect(screen.getByRole("button", { name: /^Send$/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "I checked Sent: it was sent" }));
    expect(recovered).toHaveValue("New unsent edit");
    expect(screen.getByRole("button", { name: /^Send$/ })).toBeEnabled();
    fireEvent.change(await open(b), { target: { value: "Separate thread" } });
    expect(screen.getByRole("button", { name: /^Send$/ })).toBeEnabled();
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/send"))).toHaveLength(1);
  });

  it("does not call the send endpoint when saving the attempt fails", async () => {
    mount(); const dialog = await compose();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Quota"); });
    fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    expect(await screen.findByText(/Send was not started/)).toBeInTheDocument();
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/send"))).toHaveLength(0);
  });

  it.each(["outcome_unknown", "provider_accepted"])("keeps the settled %s outcome visible if its storage update fails", async status => {
    let finish;
    sendResponse = () => new Promise(resolve => { finish = resolve; });
    mount(); const dialog = await compose();
    fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Quota after submit"); });
    await act(async () => finish(status === "provider_accepted"
      ? response({ success: true, status, messageId: "fixture-message" }) : response({ status }, 202)));
    if (status === "provider_accepted") fireEvent.click(screen.getByRole("button", { name: "New email" }));
    expect(await screen.findByText(status === "provider_accepted" ? /Gmail accepted this email/ : /Email outcome unknown/)).toBeInTheDocument();
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    expect(screen.getByRole("button", { name: status === "provider_accepted" ? "Dismiss accepted send" : "I checked Sent: it was sent" })).toBeInTheDocument();
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/send"))).toHaveLength(1);
  });

  it("inserts public Quick Links once and keeps the email draft after closing the picker", async () => {
    loadResponses["link-library"] = () => response({ links: [
      { key: "quote", name: "Request a quote", category: "booking", url: "https://www.wavespestcontrol.com/quote/" },
    ] });
    mount();
    await compose();
    for (let i = 0; i < 2; i++) {
      const trigger = screen.getByRole("button", { name: "Quick Links", exact: true });
      expect(trigger).toHaveClass("ui-mic");
      expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(trigger);
      const picker = await screen.findByRole("dialog", { name: "Quick Links" });
      expect(picker).toHaveStyle({ zIndex: 1100 });
      expect(within(picker).queryByRole("button", { name: /Card request|Pay balance|Contract signing/ })).not.toBeInTheDocument();
      fireEvent.click(await within(picker).findByRole("button", { name: /^Request a quote/ }));
    }
    expect(screen.getByLabelText("Message *")).toHaveValue("Unsent compose text\n\nRequest a quote: https://www.wavespestcontrol.com/quote/");
    expect(screen.getByLabelText("To *")).toHaveValue("recipient@example.invalid");
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/link-library"))).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/send"))).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Quick Links", exact: true }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Quick Links" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "New email" })).toBeInTheDocument();
  });

  it("sends a guide separately from email with an explicit customer and keeps the unsent message", async () => {
    loadResponses["link-library"] = () => response({ links: [] });
    loadResponses.customers = () => response({ customers: [
      { id: "fixture-guide-customer", first_name: "Guide", last_name: "Fixture", email: "recipient@example.invalid", phone: "9415550111" },
    ] });
    loadResponses["send-prep"] = () => response({ success: true, message: "Fixture guide emailed." });
    mount(); await compose();
    fireEvent.click(screen.getByRole("button", { name: "Quick Links", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: /^Lawn treatment/ }));
    expect(screen.getByRole("searchbox", { name: "Search customer" })).toHaveValue("recipient@example.invalid");
    expect(screen.getByRole("radio", { name: "Email only" })).toBeChecked();
    fireEvent.click(await screen.findByRole("button", { name: /Guide Fixture/ }));
    fireEvent.click(screen.getByRole("button", { name: "Send by email" }));
    await screen.findByText("Fixture guide emailed.");
    const guideSends = fetch.mock.calls.filter(([url]) => url.endsWith("/send-prep"));
    expect(guideSends).toHaveLength(1);
    expect(JSON.parse(guideSends[0][1].body)).toEqual({ customerId: "fixture-guide-customer", pestType: "lawn", channel: "email" });
    fireEvent.click(within(screen.getByRole("dialog", { name: "Quick Links" })).getByRole("button", { name: "Close", exact: true }));
    expect(screen.getByLabelText("Message *")).toHaveValue("Unsent compose text");
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/email/send"))).toHaveLength(0);
  });

  it("adds Quick Links to the selected reply and hides the picker when the channel is inactive", async () => {
    loadResponses["link-library"] = () => response({ links: [] });
    const view = mount();
    fireEvent.change(await open(a), { target: { value: "Reply for A" } });
    tapBox();
    fireEvent.click(screen.getByRole("button", { name: "Quick Links", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: /^Portal login/ }));
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("Reply for A\n\nManage your account and appointments here: https://portal.wavespestcontrol.com/login");
    fireEvent.click(screen.getByRole("button", { name: "Quick Links", exact: true }));
    view.rerender(emailRoute(false));
    expect(screen.queryByRole("dialog", { name: "Quick Links" })).not.toBeInTheDocument();
    view.rerender(emailRoute());
    expect(screen.queryByRole("dialog", { name: "Quick Links" })).not.toBeInTheDocument();
    await open(b);
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("");
  });

  it("keeps a pending guide send and its outcome when the email compose channel is hidden", async () => {
    let complete;
    loadResponses["link-library"] = () => response({ links: [] });
    loadResponses.customers = () => response({ customers: [
      { id: "fixture-guide-customer", first_name: "Guide", last_name: "Fixture", email: "recipient@example.invalid" },
    ] });
    loadResponses["send-prep"] = () => new Promise((resolve) => { complete = resolve; });
    const view = mount(); await compose();
    fireEvent.click(screen.getByRole("button", { name: "Quick Links", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: /^Lawn treatment/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Guide Fixture/ }));
    fireEvent.click(screen.getByRole("button", { name: "Send by email" }));
    view.rerender(emailRoute(false));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    view.rerender(emailRoute());
    tapBox("Message");
    fireEvent.click(screen.getByRole("button", { name: "Quick Links", exact: true }));
    expect(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();
    await act(async () => complete(response({ success: true, message: "Fixture guide emailed." })));
    expect(within(screen.getByRole("dialog", { name: "Quick Links" })).getByRole("status")).toHaveTextContent("Fixture guide emailed.");
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/send-prep"))).toHaveLength(1);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Quick Links" })).getByRole("button", { name: "Close", exact: true }));
    expect(screen.getByLabelText("Message *")).toHaveValue("Unsent compose text");
  });

  it("preserves recipient, thread and HTML body fields for replies and new messages", async () => {
    mount();
    fireEvent.change(await open(a), { target: { value: "First line\nSecond line" } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue(""));
    const dialog = await compose();
    fireEvent.change(screen.getByLabelText("To *"), { target: { value: "  recipient@example.invalid  " } });
    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "  " } });
    fireEvent.change(screen.getByLabelText("Message *"), { target: { value: "New first line\nNew second line" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const sends = fetch.mock.calls.filter(([url]) => url.endsWith("/email/send")).map(([, options]) => options);
    expect(sends.map(({ body }) => JSON.parse(body))).toEqual([
      { to: a.from_address, subject: `Re: ${a.subject}`, body: "First line<br>Second line", threadId: a.gmail_thread_id, replyEmailId: a.id, idempotencyKey: expect.any(String) },
      { to: "recipient@example.invalid", subject: "(no subject)", body: "New first line<br>New second line", idempotencyKey: expect.any(String) },
    ]);
    for (const options of sends) expect(options).toMatchObject({ method: "POST", headers: { Authorization: "Bearer fixture-token", "Content-Type": "application/json" } });
  });

  it("keeps filter, pagination, search and archive parameters on the inbox contract", async () => {
    loadResponses.inbox = () => response({ emails: inbox, total: 101 });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Next", exact: true }));
    const latestInbox = () => new URL(fetch.mock.calls.filter(([url]) => url.includes("/email/inbox?")).at(-1)[0], "https://fixture.invalid").searchParams;
    await waitFor(() => expect(latestInbox().get("page")).toBe("2"));
    for (const [label, category] of [["Unread", "unread"], ["Starred", "starred"], ["Leads", "leads"], ["Invoices", "invoices"], ["Customer", "customer"], ["Complaints", "complaints"], ["Vendor", "vendor"], ["All", null]]) {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${label}( \\(\\d+\\))?$`) }));
      await waitFor(() => expect(latestInbox().get("category")).toBe(category));
      expect(latestInbox().get("page")).toBe("1");
    }
    fireEvent.change(screen.getByRole("searchbox", { name: "Search emails" }), { target: { value: "fixture & notes" } });
    fireEvent.click(screen.getByRole("button", { name: "Archived", exact: true }));
    await waitFor(() => expect(Object.fromEntries(latestInbox())).toEqual({ page: "1", limit: "50", is_archived: "true", search: "fixture & notes" }));
  });

  it.each(["object", "json", "malformed"])("renders %s classification data without losing the message or reply", async (format) => {
    const details = { urgency: "high", person_name: "Fixture sender", phone: "9415550101", service_interest: "Synthetic service", invoice_amount: 42, vendor_name: "Fixture vendor" };
    const message = { ...a, classification: "vendor_invoice", expense_id: "fixture-expense", extracted_data: format === "object" ? details : format === "json" ? JSON.stringify(details) : "{invalid fixture json" };
    inbox = [message];
    mount(); await open(message);
    expect(await screen.findByText(a.body_text)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("");
    if (format === "malformed") {
      expect(screen.queryByText("AI classification:")).not.toBeInTheDocument();
      return;
    }
    for (const value of ["Urgency: high", "Fixture sender", "9415550101", "Synthetic service", "$42", "Fixture vendor"]) {
      expect(screen.getByText(value, { exact: true })).toBeInTheDocument();
    }
    expect(screen.getByText(/Expense logged/)).toBeInTheDocument();
  });

  it.each([
    [{ spam_blocked: 3 }, true],
    [{ spam_quarantined: 3, spam_blocked: 9 }, true],
    [{ spam_quarantined: 0, spam_blocked: 9 }, false],
  ])("preserves digest counters and the legacy spam fallback for %j", async (spam, visible) => {
    loadResponses["daily-digest"] = () => response({ total_received: 17, leads_created: 2, invoices_processed: 4, domains_blocked_today: 0, ...spam });
    mount();
    expect(await screen.findByText("received")).toHaveTextContent("17 received");
    expect(screen.getByText("leads created")).toHaveTextContent("2 leads created");
    expect(screen.getByText("invoices", { exact: true })).toHaveTextContent("4 invoices");
    expect(screen.queryByText("domains blocked")).not.toBeInTheDocument();
    if (visible) expect(screen.getByText("spam quarantined")).toHaveTextContent("3 spam quarantined");
    else expect(screen.queryByText("spam quarantined")).not.toBeInTheDocument();
  });

  it("recovers compose after unmount and supports explicit discard", async () => {
    const view = mount(); await compose(); view.unmount();
    mount(); fireEvent.click(await screen.findByRole("button", { name: "Resume draft" }));
    expect(screen.getByLabelText("Message *")).toHaveValue("Unsent compose text");
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    fireEvent.click(screen.getByRole("button", { name: "New email" }));
    expect(screen.getByLabelText("Message *")).toHaveValue("");
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/send"))).toHaveLength(0);
  });

  it("keeps replies separate across messages and preserves query/hash context", async () => {
    window.history.replaceState({}, "", "/admin/communications?tag=a&tag=b#tab=email&source=bell");
    const view = mount();
    fireEvent.change(await open(a), { target: { value: "Reply for A" } });
    fireEvent.change(await open(b), { target: { value: "Reply for B" } });
    expect(await open(a)).toHaveValue("Reply for A");
    expect(new URLSearchParams(window.location.search).getAll("tag")).toEqual(["a", "b"]);
    expect(window.location.hash).toBe("#tab=email&source=bell");
    view.unmount(); mount();
    expect(await screen.findByRole("textbox", { name: "Reply" })).toHaveValue("Reply for A");
  });

  it.each(["single", "multiple", "remount"])("returns to the original inbox after %s message browsing", async (mode) => {
    window.history.replaceState({ idx: 0 }, "", "/admin?fixture=previous");
    window.history.pushState({ idx: 1 }, "", "/admin/communications?tag=fixture#tab=email");
    let view = mount();
    await open(a);
    if (mode !== "single") await open(b);
    if (mode === "remount") {
      view.unmount(); view = mount();
      await screen.findByText(b.body_text);
      act(() => window.history.back());
      await screen.findByText(a.body_text);
      act(() => window.history.forward());
      await screen.findByText(b.body_text);
    }
    fireEvent.click(screen.getByRole("button", { name: "Back", exact: true }));
    await waitFor(() => expect(window.location.search).toBe("?tag=fixture"));
    expect(window.history.state.idx).toBe(1);
    expect(window.location.hash).toBe("#tab=email");
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Reply", exact: true })).not.toBeInTheDocument());
    await waitFor(() => expect(document.activeElement).toBe(mode === "remount"
      ? screen.getByRole("searchbox", { name: "Search emails" })
      : screen.getByRole("button", { name: (name) => name.startsWith("Open email:") && name.includes((mode === "single" ? a : b).subject) })));
    view.unmount();
    window.history.back();
    await waitFor(() => expect(window.location.pathname + window.location.search).toBe("/admin?fixture=previous"));
  });

  it("replaces a direct-linked message with the inbox without leaving Communications", async () => {
    window.history.replaceState({ idx: 0 }, "", "/admin?fixture=previous");
    window.history.pushState({ idx: 1 }, "", `/admin/communications?id=${a.id}&tag=fixture#tab=email`);
    mount(); await screen.findByText(a.body_text);
    fireEvent.click(screen.getByRole("button", { name: "Back", exact: true }));
    await waitFor(() => expect(window.location.search).toBe("?tag=fixture"));
    expect(window.location.pathname).toBe("/admin/communications");
    expect(window.history.state.idx).toBe(1);
    await waitFor(() => expect(screen.getByRole("searchbox", { name: "Search emails" })).toHaveFocus());
  });

  it("restores focus to the opened row when browser Back closes the conversation", async () => {
    window.history.replaceState({ idx: 0 }, "", "/admin/communications#tab=email");
    mount(); await open(a);
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("id")).toBe(a.id));
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Reply", exact: true })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: (name) => name.startsWith("Open email:") && name.includes(a.subject) })).toHaveFocus());
  });

  it("actually renders an archived or off-page message reached by a deep link", async () => {
    inbox = [];
    window.history.replaceState({}, "", `/admin/communications?id=${a.id}#tab=email`);
    mount();
    expect(await screen.findByText(a.body_text)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Reply" })).toBeInTheDocument();
    expect(screen.getByText("0 matching messages")).toBeInTheDocument();
  });

  it("opens a newly linked message from Blocked senders without losing its prior reply", async () => {
    mount();
    fireEvent.change(await open(a), { target: { value: "Retained reply for A" } });
    fireEvent.click(screen.getByRole("button", { name: "Blocked" }));
    expect(screen.queryByRole("textbox", { name: "Reply" })).not.toBeInTheDocument();
    act(() => {
      window.history.pushState({}, "", `/admin/communications?id=${b.id}#tab=email`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(await screen.findByText(b.body_text)).toBeInTheDocument();
    expect(await open(a)).toHaveValue("Retained reply for A");
  });

  it.each([false, true])("refreshes Gmail connection status on activation (initially connected: %s)", async (initial) => {
    let connected = initial;
    loadResponses.status = () => response({ connected });
    const view = mount();
    await screen.findByRole("button", { name: initial ? "New email" : "Connect Gmail account" });
    view.rerender(emailRoute(false));
    connected = !initial;
    view.rerender(emailRoute());
    expect(await screen.findByRole("button", { name: connected ? "New email" : "Connect Gmail account" })).toBeInTheDocument();
  });

  it.each(["disconnected", "failed"])("ignores an older %s connection check after reconnecting", async (stale) => {
    const pending = [];
    loadResponses.status = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
    const view = mount();
    await waitFor(() => expect(pending).toHaveLength(1));
    view.rerender(emailRoute(false));
    view.rerender(emailRoute());
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => pending[1].resolve(response({ connected: true })));
    await screen.findByRole("button", { name: "New email" });
    await act(async () => stale === "failed" ? pending[0].reject(new Error("Synthetic connection check failure")) : pending[0].resolve(response({ connected: false })));
    expect(screen.getByRole("button", { name: "New email" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect Gmail account" })).not.toBeInTheDocument();
  });

  it.each([404, 503, "network"])("clears the previous message while a changed link loads or fails (%s)", async (failure) => {
    mount();
    fireEvent.change(await open(a), { target: { value: "Unsent reply for A" } });
    let finish;
    messageResponse = () => new Promise((resolve, reject) => { finish = () => failure === "network" ? reject(new Error("Synthetic fetch failure")) : resolve(response({}, failure)); });
    act(() => {
      window.history.pushState({}, "", `/admin/communications?id=${b.id}#tab=email`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith(`/message/${b.id}`))).toBe(true));
    expect(screen.queryByRole("textbox", { name: "Reply" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Archive$/ })).not.toBeInTheDocument();
    await act(async () => finish());
    expect(screen.queryByRole("textbox", { name: "Reply" })).not.toBeInTheDocument();
    messageResponse = null;
    expect(await open(a)).toHaveValue("Unsent reply for A");
  });

  it("updates the visible star and classification for an off-list message", async () => {
    inbox = [];
    window.history.replaceState({}, "", `/admin/communications?id=${a.id}#tab=email`);
    mount();
    await screen.findByText(a.body_text);
    fireEvent.click(screen.getByRole("button", { name: `Star ${a.subject}` }));
    expect(await screen.findByRole("button", { name: `Unstar ${a.subject}` })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Label" }));
    fireEvent.click(screen.getByRole("button", { name: "Let AI choose" }));
    expect(await screen.findByText("AI classification:")).toBeInTheDocument();
  });

  it("exposes the selected row as expanded and links it to its conversation", async () => {
    mount();
    expect(await screen.findByText(a.subject)).toBeInTheDocument();
    expect(screen.queryByRole("button", { expanded: true })).not.toBeInTheDocument();
    const reply = await open(a);
    const row = screen.getByRole("button", { expanded: true });
    expect(row).toHaveTextContent(a.subject);
    expect(row).toHaveAttribute("aria-controls", `email-conversation-${a.id}`);
    expect(document.getElementById(`email-conversation-${a.id}`)).toContainElement(reply);
  });

  it.each(["Archive", "Trash"].flatMap((action) => [a.id, b.id].map((id) => [action, id])))("a late %s keeps the current SMS route and message context (%s)", async (action, id) => {
    const view = mount(); await open(a);
    let finish;
    actionResponse = () => new Promise((resolve) => { finish = resolve; });
    await pressEmailAction(action);
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    view.rerender(emailRoute(false));
    act(() => {
      window.history.pushState({}, "", `/admin/communications?id=${id}&tag=new&thread=fixture-customer#tab=sms`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await act(async () => finish(response({ success: true })));
    expect(window.location.hash).toBe("#tab=sms");
    const params = new URLSearchParams(window.location.search);
    expect(params.get("tag")).toBe("new");
    expect(params.get("thread")).toBe("fixture-customer");
    expect(params.get("id")).toBe(id === a.id ? null : b.id);
  });

  it.each(["Archive", "Trash"])("a late %s cannot navigate after leaving Communications", async (action) => {
    const view = mount(); await open(a);
    let finish;
    actionResponse = () => new Promise((resolve) => { finish = resolve; });
    await pressEmailAction(action);
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    view.unmount();
    window.history.pushState({}, "", "/admin/settings?tab=general");
    await act(async () => finish(response({ success: true })));
    expect(window.location.pathname + window.location.search).toBe("/admin/settings?tab=general");
  });

  it.each([
    ["inbox", { emails: [{ ...b, subject: "Fresh inbox result" }], total: 1 }, { emails: [{ ...a, subject: "Stale inbox result" }], total: 1 }, "Fresh inbox result", "Stale inbox result"],
    ["stats", { unread: 9371, total: 1 }, { unread: 9361, total: 1 }, "9371", "9361"],
    ["daily-digest", { total_received: 9371 }, { total_received: 9361 }, "9371", "9361"],
    ["blocked", { blocked: [{ id: "fixture-new", domain: "fresh.example.invalid", created_at: new Date().toISOString() }] }, { blocked: [{ id: "fixture-old", domain: "stale.example.invalid", created_at: new Date().toISOString() }] }, "fresh.example.invalid", "stale.example.invalid"],
  ])("returning to Email refreshes %s and ignores its older response", async (dataset, fresh, stale, freshText, staleText) => {
    const pending = [];
    loadResponses[dataset] = () => new Promise((resolve) => pending.push(resolve));
    const view = mount();
    if (dataset === "blocked") fireEvent.click(await screen.findByRole("button", { name: "Blocked" }));
    await waitFor(() => expect(pending).toHaveLength(1));
    view.rerender(emailRoute(false));
    view.rerender(emailRoute());
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => pending[1](response(fresh)));
    expect(await screen.findByText(freshText, { exact: true })).toBeInTheDocument();
    await act(async () => pending[0](response(stale)));
    expect(screen.getByText(freshText, { exact: true })).toBeInTheDocument();
    expect(screen.queryByText(staleText, { exact: true })).not.toBeInTheDocument();
  });

  it("releases the send guard when authentication fails before the send handler runs", async () => {
    sendResponse = () => response({ error: "Admin authentication required" }, 401);
    mount(); const dialog = await compose();
    fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    expect(await screen.findByText(/not authorized to send email/)).toBeInTheDocument();
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    expect(screen.getByLabelText("Message *")).toHaveValue("Unsent compose text");
    expect(JSON.parse(sessionStorage.getItem("waves_admin_email_drafts_v1")).attempts).toEqual({});
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving); expect(leaving.defaultPrevented).toBe(false);
    sendResponse = null;
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url.endsWith("/send"))).toHaveLength(2));
  });

  it("retains a failed compose and clears it only after a confirmed send", async () => {
    sendResponse = () => response({ error: "Synthetic send failure", status: "failed" }, 502);
    const view = mount(); const dialog = await compose();
    fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    expect(await screen.findByText("Failed to send: Synthetic send failure")).toBeInTheDocument();
    view.unmount(); mount(); fireEvent.click(await screen.findByRole("button", { name: "Resume draft" }));
    expect(screen.getByLabelText("Message *")).toHaveValue("Unsent compose text");
    sendResponse = null;
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "New email" }));
    expect(screen.getByLabelText("Message *")).toHaveValue("");
  });

  it("does not overwrite a newer edit when an AI draft returns late", async () => {
    let finish;
    draftResponse = () => new Promise((resolve) => { finish = resolve; });
    mount(); const reply = await open(a);
    tapBox();
    fireEvent.click(screen.getByRole("button", { name: /AI draft/ }));
    fireEvent.change(reply, { target: { value: "Owner edited while waiting" } });
    await act(async () => finish(response({ reply_draft: "Late synthetic suggestion" })));
    expect(reply).toHaveValue("Owner edited while waiting");
  });

  it("shows the sent reply in the conversation before the mail sync has it", async () => {
    mount(); const reply = await open(a);
    fireEvent.change(reply, { target: { value: "Example answer to the customer" } });
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    skipUndo();
    const history = screen.getByRole("region", { name: "Email history" });
    expect(await within(history).findByText("Example answer to the customer")).toBeInTheDocument();
    expect(within(history).getByText("You")).toBeInTheDocument();
    expect(reply).toHaveValue("");
  });

  it("shows the AI draft wait on the email that asked for it, and starts no second one meanwhile", async () => {
    let finish;
    draftResponse = () => new Promise((resolve) => { finish = resolve; });
    mount(); await open(a);
    tapBox();
    fireEvent.click(screen.getByRole("button", { name: /AI draft/ }));
    expect(screen.getByRole("button", { name: /AI draft/ })).toBeDisabled();
    await open(b);
    tapBox();
    const other = screen.getByRole("button", { name: /AI draft/ });
    expect(other).not.toHaveAttribute("aria-busy", "true");
    expect(other).toBeDisabled();
    await act(async () => finish(response({ reply_draft: "Late synthetic suggestion" })));
    expect(other).toBeEnabled();
  });

  it("words typed before an AI draft can come back, and details nobody mentioned are named", async () => {
    draftResponse = async () => response({ reply_draft: "It is $39 a month.", check: ["$39"] });
    mount(); const reply = await open(a);
    fireEvent.change(reply, { target: { value: "My own words" } });
    tapBox();
    fireEvent.click(screen.getByRole("button", { name: "AI draft" }));
    expect(await screen.findByText(/Check before sending, not in this conversation or our records: \$39\./)).toBeInTheDocument();
    expect(reply).toHaveValue("It is $39 a month.");
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    expect(screen.getByRole("button", { name: "Undo AI draft" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    fireEvent.click(screen.getByRole("button", { name: "Undo AI draft" }));
    expect(reply).toHaveValue("My own words");
    expect(screen.queryByText(/AI draft loaded/)).toBeNull();
    fireEvent.change(reply, { target: { value: "" } });
    tapBox();
    fireEvent.click(screen.getByRole("button", { name: "AI draft" }));
    expect(await screen.findByText(/AI draft loaded/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo AI draft" })).toBeNull();
  });

  it("names a file that stays behind in the Gmail draft", async () => {
    draftResponse = async () => response({ reply_draft: "Please see the attached.", files_in_gmail: ["Quote.pdf"] });
    mount(); const reply = await open(a);
    tapBox();
    fireEvent.click(screen.getByRole("button", { name: "AI draft" }));
    await waitFor(() => expect(reply).toHaveValue("Please see the attached."));
    expect(screen.getByRole("alert")).toHaveTextContent("Only in the Gmail draft, not in this reply: Quote.pdf.");
  });

  it("shows what the email agent could not answer, before and after its draft is loaded", async () => {
    Object.assign(a, { draft_ready: true, draft_office_note: "refund date" });
    draftResponse = async () => response({ reply_draft: "We still need to confirm the refund.", office_note: "refund date" });
    try {
      mount(); const reply = await open(a);
      expect(screen.getByText(/^Draft ready\. Tap/)).toHaveTextContent("Not answered: refund date");
      tapBox();
      fireEvent.click(screen.getByRole("button", { name: "AI draft" }));
      await waitFor(() => expect(reply).toHaveValue("We still need to confirm the refund."));
      expect(screen.getByText("Not answered: refund date")).toBeInTheDocument();
    } finally { delete a.draft_ready; delete a.draft_office_note; }
  });

  it("an email with a waiting draft says so, and AI draft brings that one until there are words in the box", async () => {
    const asked = () => JSON.parse(fetch.mock.calls.filter(([url]) => String(url).endsWith("/ai-draft")).at(-1)[1].body);
    a.draft_ready = true;
    try {
      mount(); expect(await screen.findByText("Draft ready")).toBeInTheDocument();
      const reply = await open(a);
      expect(screen.getByText(/^Draft ready\. Tap the box, then AI draft/)).toBeInTheDocument();
      tapBox();
      fireEvent.click(screen.getByRole("button", { name: "AI draft" }));
      await waitFor(() => expect(reply).toHaveValue("Synthetic AI suggestion"));
      expect(asked()).toEqual({ useReady: true });
      expect(screen.queryByText(/^Only in the Gmail draft/)).toBeNull();
      expect(screen.queryByText(/^Draft ready/)).toBeNull();
      await waitFor(() => expect(screen.getByRole("button", { name: "AI draft" })).toBeEnabled());
      tapBox();
      fireEvent.click(screen.getByRole("button", { name: "AI draft" }));
      await waitFor(() => expect(asked()).toEqual({ useReady: false }));
    } finally { delete a.draft_ready; }
  });

  it("does not restore a discarded reply when an AI draft returns late", async () => {
    let finish;
    draftResponse = () => new Promise((resolve) => { finish = resolve; });
    const view = mount(); const reply = await open(a);
    tapBox();
    fireEvent.click(screen.getByRole("button", { name: /AI draft/ }));
    fireEvent.change(reply, { target: { value: "Discard this reply" } });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    view.unmount(); mount();
    await screen.findByRole("textbox", { name: "Reply" });
    await act(async () => finish(response({ reply_draft: "Late discarded suggestion" })));
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("");
  });

  it("preserves a compose edited back to the submitted text while its send is pending", async () => {
    let finish;
    sendResponse = () => new Promise((resolve) => { finish = resolve; });
    mount(); const dialog = await compose();
    fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    fireEvent.change(screen.getByLabelText("Message *"), { target: { value: "New compose edit" } });
    fireEvent.change(screen.getByLabelText("Message *"), { target: { value: "Unsent compose text" } });
    await act(async () => finish(response({ success: true, messageId: "synthetic-gmail-id", status: "provider_accepted" })));
    expect(screen.getByLabelText("Message *")).toHaveValue("Unsent compose text");
  });

  it("preserves a reply edited back to the submitted text while its send is pending", async () => {
    let finish;
    sendResponse = () => new Promise((resolve) => { finish = resolve; });
    mount(); const reply = await open(a);
    fireEvent.change(reply, { target: { value: "Submitted snapshot" } });
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    skipUndo();
    fireEvent.change(reply, { target: { value: "New reply edit" } });
    fireEvent.change(reply, { target: { value: "Submitted snapshot" } });
    await act(async () => finish(response({ success: true, messageId: "synthetic-gmail-id", status: "provider_accepted" })));
    expect(reply).toHaveValue("Submitted snapshot");
  });

  it("keeps a newer reply when the previously submitted text completes", async () => {
    let finish;
    sendResponse = () => new Promise((resolve) => { finish = resolve; });
    mount(); const reply = await open(a);
    fireEvent.change(reply, { target: { value: "Submitted snapshot" } });
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    skipUndo();
    fireEvent.change(reply, { target: { value: "New unsent edit" } });
    await act(async () => finish(response({ success: true, messageId: "synthetic-gmail-id", status: "provider_accepted" })));
    expect(reply).toHaveValue("New unsent edit");
  });

  it("shows storage failure, preserves navigation memory and warns before reload", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Synthetic quota failure"); });
    const view = mount(); await compose(); view.unmount(); mount();
    await screen.findByRole("button", { name: "Resume draft" });
    expect(screen.getByRole("alert")).toHaveTextContent("Draft recovery is unavailable");
    const reload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(reload); expect(reload.defaultPrevented).toBe(true);
  });

  it("keeps the storage failure reload warning after leaving Communications", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Synthetic quota failure"); });
    const view = mount(); await compose(); view.unmount();
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving); expect(leaving.defaultPrevented).toBe(true);
    mount(); fireEvent.click(await screen.findByRole("button", { name: "Resume draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    const discarded = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(discarded); expect(discarded.defaultPrevented).toBe(false);
  });

  it("does not offer another verified account's draft", async () => {
    const view = mount("fixture-owner-a"); await compose(); view.unmount(); mount("fixture-owner-b");
    await screen.findByRole("button", { name: "New email" });
    expect(screen.queryByRole("button", { name: "Resume draft" })).not.toBeInTheDocument();
  });

  it("clears the recovered editor when its in-flight send completes after remount", async () => {
    let finish;
    sendResponse = () => new Promise((resolve) => { finish = resolve; });
    const view = mount(); const dialog = await compose();
    fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    view.unmount(); mount();
    await screen.findByRole("button", { name: "Resume draft" });
    await act(async () => finish(response({ success: true, messageId: "synthetic-gmail-id", status: "provider_accepted" })));
    expect(screen.getByRole("button", { name: "New email" })).toBeInTheDocument();
  });

  it("keeps a pending compose disabled after remount and warns before leaving", async () => {
    let finish;
    sendResponse = () => new Promise((resolve) => { finish = resolve; });
    const view = mount(); const dialog = await compose();
    fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
    skipUndo();
    view.unmount();
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving); expect(leaving.defaultPrevented).toBe(true);
    mount(); expect(await screen.findByRole("button", { name: "Resume draft" })).toBeDisabled();
    expect(screen.getByText("Sending…")).toBeVisible();
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/send"))).toHaveLength(1);
    await act(async () => finish(response({ error: "Synthetic failure", status: "failed" }, 502)));
    expect(screen.getAllByText("Failed to send: Synthetic failure")[0]).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Resume draft" }));
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    expect(screen.getByLabelText("Message *")).toHaveValue("Unsent compose text");
    const settled = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(settled); expect(settled.defaultPrevented).toBe(false);
  });

  it("keeps a pending reply disabled after remount without submitting twice", async () => {
    let finish;
    sendResponse = () => new Promise((resolve) => { finish = resolve; });
    const view = mount();
    fireEvent.change(await open(a), { target: { value: "Pending reply" } });
    fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
    skipUndo();
    view.unmount(); mount();
    await screen.findByRole("textbox", { name: "Reply" });
    const send = screen.getByRole("button", { name: "Send", exact: true });
    expect(send).toBeDisabled(); fireEvent.click(send);
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/send"))).toHaveLength(1);
    await act(async () => finish(response({ success: true, messageId: "synthetic-gmail-id", status: "provider_accepted" })));
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("");
  });
});

it("shows a failed send on the page when Gmail disconnects with a draft open", async () => {
  let finish;
  sendResponse = () => new Promise((resolve) => { finish = resolve; });
  const view = mount();
  const dialog = await compose();
  fireEvent.click(within(dialog).getByRole("button", { name: "Send", exact: true }));
  skipUndo();
  view.rerender(emailRoute(false));
  await act(async () => finish(response({ status: "failed", error: "Fixture rejected" }, 502)));
  loadResponses.status = () => response({ connected: false });
  view.rerender(emailRoute());
  await screen.findByRole("button", { name: "Connect Gmail account" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(within(view.container).getByText(/Fixture rejected/)).toBeVisible();
  expect(fetch.mock.calls.filter(([url]) => url.endsWith("/send"))).toHaveLength(1);
});

it("keeps a failed reply visible when a different conversation sends successfully", async () => {
  let finish;
  sendResponse = () => new Promise((resolve) => { finish = resolve; });
  mount();
  fireEvent.change(await open(a), { target: { value: "Original reply" } });
  fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
  skipUndo();
  const other = await open(b);
  await act(async () => finish(response({ error: "First fixture failed", status: "failed" }, 502)));
  expect(await screen.findByText(/A reply in another conversation needs attention/)).toBeVisible();
  expect(screen.queryByText(/First fixture failed/)).toBeNull();
  sendResponse = null;
  fireEvent.change(other, { target: { value: "Separate reply" } });
  fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
  skipUndo();
  expect(await screen.findByText("Reply sent.")).toBeVisible();
  expect(screen.getByText(/A reply in another conversation needs attention/)).toBeVisible();
  expect(await open(a)).toHaveValue("Original reply");
  expect(await screen.findByText("Failed to send reply: First fixture failed")).toBeVisible();
  expect(screen.queryByText(/A reply in another conversation needs attention/)).toBeNull();
});

it.each([false, true])("clears the resolved reply warning after a Sent check (settled elsewhere: %s)", async (elsewhere) => {
  sessionStorage.setItem("waves_email_schedule_uncertain:fixture-owner", JSON.stringify({
    [`reply:${a.id}`]: { request: "may_have_sent", rowId: "sample-row", clientKey: null },
  }));
  const { result } = renderHook(() => useEmailEditor("fixture-owner"));
  fetch.mockResolvedValueOnce(response({}, 503));
  await act(async () => result.current.resolveSentCheck(a.id, false));
  expect(result.current.sendFeedback.replies[a.id].error).toBe(true);
  fetch.mockResolvedValueOnce(elsewhere ? response({ status: "cancelled" }, 409) : response({ success: true }));
  await act(async () => result.current.resolveSentCheck(a.id, false));
  if (elsewhere) {
    expect(result.current.sendFeedback.replies[a.id].error).toBe(true);
    await act(async () => result.current.confirmScheduleChecked(a.id));
  }
  expect(result.current.scheduleUnconfirmed(a.id)).toBe(false);
  expect(result.current.sendFeedback.replies[a.id]).toBeUndefined();
});

it.each([[false, true], [false, false], [true, true], [true, false]])(
  "keeps the failed reply when an earlier AI request finishes (scheduled: %s, suggestion: %s)", async (scheduled, success) => {
  let finish;
  draftResponse = () => new Promise((resolve) => { finish = resolve; });
  sendResponse = () => response({ error: "Fixture rejected", status: "failed" }, 502);
  loadResponses.schedule = sendResponse;
  const { result } = renderHook(() => useEmailEditor("fixture-owner"));
  act(() => result.current.setReplyDraft(a.id, "Keep this text"));
  let suggestion;
  act(() => { suggestion = result.current.handleAiDraft(a, () => true); });
  await act(async () => scheduled
    ? result.current.handleReplySchedule(a, "2099-05-01T12:00:00Z", vi.fn())
    : skipUndo(result.current.handleReply(a, vi.fn())));
  await act(async () => {
    finish(response({ reply_draft: "Late suggestion" }, success ? 200 : 503));
    await suggestion;
  });
  expect(result.current.drafts.replies[a.id]).toBe("Keep this text");
  expect(result.current.sendFeedback.replies[a.id].message).toMatch(/Fixture rejected/);
});

it("keeps the failed reply warning when refreshing the selected message fails", async () => {
  sendResponse = () => response({ error: "Fixture rejected", status: "failed" }, 502);
  const view = mount();
  fireEvent.change(await open(a), { target: { value: "Keep this text" } });
  fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
  skipUndo();
  expect(await screen.findByText(/Fixture rejected/)).toBeVisible();
  messageResponse = () => response({}, 503);
  view.rerender(emailRoute(false));
  view.rerender(emailRoute(true));
  expect(await screen.findByText(/The linked email is unavailable/)).toBeVisible();
  expect(screen.getByText(/reply .*needs attention/i)).toBeVisible();
});

it("keeps a failed suggestion local to its reply without reporting a failed send", async () => {
  draftResponse = () => response({}, 503);
  mount();
  await open(a);
  tapBox();
  fireEvent.click(screen.getByRole("button", { name: /AI draft/ }));
  expect(await screen.findByText(/Could not create an AI draft/)).toBeVisible();
  await open(b);
  expect(screen.queryByText(/reply .*needs attention/i)).toBeNull();
  expect(screen.queryByText(/Could not create an AI draft/)).toBeNull();
});
