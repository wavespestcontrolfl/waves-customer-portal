// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Link, MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SmsTab } from "./CommunicationsPageV2";
import { forgetPhoneLists, switchPhoneTab } from "../../hooks/usePhoneListReturn";
import { SMS_DRAFT_STORAGE_KEY } from "../../hooks/useSmsDraft";

vi.mock("../../utils/imageCompression", async (original) => ({ ...await original(), fitImagesToBudget: async (files) => ({ ok: true, files }) }));
const mockNavigate = vi.fn();
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, useNavigate: () => mockNavigate };
});

const line = "+19413187612";
const inbound = (id, body, phone = "+19415550100") => ({
  id, from: phone, to: line, direction: "inbound", body, isRead: true,
  createdAt: "2024-07-01T12:00:00Z",
});
let messages, failLog, hasMore, loadLog;
const attachment = { url: "https://example.invalid/gate.png", key: "fixture/gate", fileName: "gate.png", size: 4, mimeType: "image/png", attachmentToken: "fixture-token" };
const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const tick = async (ms = 350) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const logRequests = () => fetch.mock.calls.filter(([url]) => String(url).includes("/communications/log?"));
const PILES = { all: "All", unanswered: "Unanswered", unread: "Unread", unknown: "Unknown", spam: "Spam", log: "Log" };
const pileTab = (name) => screen.getByRole("tab", { name: PILES[name] });
const pile = async (name) => { fireEvent.click(pileTab(name)); await tick(); };
const searchBox = () => screen.getByRole("searchbox", { name: "Search texts by name, phone, or message" });
const chatIsOpen = () => Boolean(screen.queryByRole("button", { name: "Back" }));
// Text keeps the chat open; Back returns to the list.
const back = () => fireEvent.click(screen.getByRole("button", { name: "Back" }));
const markAll = () => screen.queryByRole("button", { name: "Mark all read" });
const setup = (route = "/") => render(<SmsTab active />, { wrapper: ({ children }) => <MemoryRouter initialEntries={[route]}>{children}</MemoryRouter> });
const setupWithOwner = (id, props = {}) => render(<MemoryRouter><Routes><Route element={<Outlet context={{ user: { id, role: "admin" } }} />}><Route path="*" element={<SmsTab active {...props} />} /></Route></Routes></MemoryRouter>);
const savedApproval = {
  msgBody: "Edited approval reply", fromNumber: "+19415550199", selectedCustomerId: "customer-a",
  threadLock: { contactPhone: "+19415550100", ourNumber: "+19415550199", label: "Fixture office" },
  loadedMessageDraft: { id: "approval-a", draftResponse: "Original reply", recipientPhone: "+19415550100", fromNumber: "+19415550199" },
};
const saveDraft = (owner, draft) => sessionStorage.setItem(SMS_DRAFT_STORAGE_KEY, JSON.stringify({ owners: { [owner]: { "9415550100": draft } } }));

beforeEach(() => {
  vi.useFakeTimers();
  mockNavigate.mockReset();
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.setItem("waves_admin_token", "synthetic-token");
  sessionStorage.clear();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = () => "blob:fixture-preview";
    static revokeObjectURL = vi.fn();
  });
  messages = [inbound("a", "Please check the gate")];
  failLog = false; hasMore = false; loadLog = null;
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const parsed = new URL(String(url), "http://localhost");
    if (parsed.pathname.endsWith("/log")) {
      if (loadLog) return loadLog(parsed);
      return failLog ? response({ error: "Unavailable" }, 503) : response({ messages, hasMore, page: Number(parsed.searchParams.get("page")) });
    }
    if (parsed.pathname.endsWith("/blocked-numbers")) return response({ numbers: [] });
    if (parsed.pathname.endsWith("/attach")) return response({ attachments: [attachment] });
    if (parsed.pathname.endsWith("/sms")) return response({ sent: true, providerMessageId: "SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    if (parsed.pathname.endsWith("/drafts/approval-a")) return response({ id: "approval-a", draftResponse: "Original reply", recipientPhone: "+19415550100", customerPhone: "+19415550100", customerId: "customer-a", resolvedFromNumber: "+19415550199" });
    return response({});
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); window.history.replaceState({}, "", "/"); });

it("shows a recoverable load error instead of an empty inbox", async () => {
  failLog = true;
  setup(); await tick();
  expect(screen.getByRole("alert")).toHaveTextContent("Messages could not be refreshed");
  expect(screen.queryByText("No conversations found.")).not.toBeInTheDocument();
  failLog = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" })); await tick();
  expect(screen.getByText("Please check the gate")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it.each(["thread", "log"])("dismisses a callback if the text %s changes linked accounts", async (view) => {
  messages[0].linkedCustomerId = "account-a";
  setup(); await tick();
  if (view === "log") await pile("log");
  fireEvent.click(screen.getByText("Please check the gate")); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Call" })); await tick(0);
  const approval = screen.getByRole("dialog", { name: "Confirmation" });
  await tick(30000);
  expect(approval).toBeVisible();
  messages = messages.map((m) => ({ ...m, linkedCustomerId: "account-b" }));
  await tick(30000);
  expect(approval).not.toBeInTheDocument();
  expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/communications/call"))).toBe(false);
});

it("retains messages on a failed refresh and recovers with new messages", async () => {
  setup(); await tick();
  failLog = true; await tick(30000);
  expect(screen.getByText("Please check the gate")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("last successful load");
  failLog = false; messages = [...messages, inbound("b", "Another request", "+19415550101")];
  await tick(30000);
  expect(screen.getByText("Another request")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("pauses polling while hidden or on another channel and refreshes on return", async () => {
  const view = setup(); await tick();
  const initialCalls = logRequests().length;
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  await tick(60000);
  expect(logRequests()).toHaveLength(initialCalls);
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  fireEvent(document, new Event("visibilitychange")); await tick();
  expect(logRequests()).toHaveLength(initialCalls + 1);
  view.rerender(<SmsTab active={false} />); await tick(60000);
  expect(logRequests()).toHaveLength(initialCalls + 1);
  view.rerender(<SmsTab active />); await tick();
  expect(logRequests()).toHaveLength(initialCalls + 2);
});

it("polls messages without repeating the blocklist query", async () => {
  setup(); await tick();
  const callsTo = (path) => fetch.mock.calls.filter(([url]) => String(url).endsWith(path));
  await tick(90000);
  fireEvent(document, new Event("visibilitychange")); await tick();
  expect(logRequests()).toHaveLength(5);
  expect(callsTo("/blocked-numbers")).toHaveLength(1);
});

it("requires a recipient before composing text, media, or a scheduled send", async () => {
  const { container } = setup(); await tick();
  expect(screen.getByRole("textbox", { name: "Text message" })).toBeDisabled();
  expect(container.querySelector('input[type="file"]')).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Search by name or enter phone number"), { target: { value: "+19415550100" } });
  expect(screen.getByRole("textbox", { name: "Text message" })).toBeEnabled();
  expect(container.querySelector('input[type="file"]')).toBeEnabled();
});

it("keeps refreshed arrivals first in the log and uses the latest inbound for AI Draft", async () => {
  setup(); await tick();
  fireEvent.click(screen.getByText("Please check the gate"));
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  back();
  messages = [{ ...inbound("new", "The gate is now open"), createdAt: "2024-07-01T12:02:00Z" }, ...messages];
  await tick(30000);
  await pile("log");
  const latest = screen.getByText("The gate is now open");
  const older = screen.getByText("Please check the gate");
  expect(latest.compareDocumentPosition(older) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "AI Draft", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/ai-draft"));
  expect(JSON.parse(request[1].body)).toMatchObject({ lastMessage: "The gate is now open" });
});

it("updates the open conversation when a delivery receipt changes without a new message", async () => {
  messages.push({ id: "reply", direction: "outbound", from: line, to: "+19415550100", body: "We will check", status: "sent", messageType: "manual", createdAt: "2024-07-01T12:01:00Z" });
  setup(); await tick();
  fireEvent.click(screen.getByText("We will check")); await tick();
  expect(screen.getByText("Sent to carrier")).toBeInTheDocument();
  messages = messages.map((message) => message.id === "reply" ? { ...message, status: "undelivered" } : message);
  await tick(30000);
  expect(screen.getByText("Undelivered")).toBeInTheDocument();
});

it("does not replace a newer search with a delayed previous result", async () => {
  setup(); await tick();
  let resolveOld;
  loadLog = (url) => url.searchParams.get("search") === "old"
    ? new Promise((resolve) => { resolveOld = resolve; })
    : response({ messages: [inbound("new", "Current search result")], page: 1 });
  const search = searchBox();
  fireEvent.change(search, { target: { value: "old" } }); await tick();
  fireEvent.change(search, { target: { value: "new" } }); await tick();
  await act(async () => resolveOld(response({ messages: [inbound("old", "Stale result")], page: 1 })));
  expect(screen.getByText("Current search result")).toBeInTheDocument();
  expect(screen.queryByText("Stale result")).not.toBeInTheDocument();
});

it("keeps older history but restarts pagination so refreshed pages cannot be skipped", async () => {
  loadLog = (url) => response({ messages: [inbound(url.searchParams.get("page"), `Page ${url.searchParams.get("page")}`, `+1941555010${url.searchParams.get("page")}`)], hasMore: true, page: Number(url.searchParams.get("page")) });
  setup(); await tick();
  fireEvent.click(screen.getByRole("button", { name: /Load older/ })); await tick();
  expect(screen.getByText("Page 2")).toBeInTheDocument();
  loadLog = (url) => response({ messages: [inbound(`fresh-${url.searchParams.get("page")}`, `Fresh page ${url.searchParams.get("page")}`, `+1941555020${url.searchParams.get("page")}`)], hasMore: true, page: Number(url.searchParams.get("page")) });
  await tick(30000);
  expect(screen.getByText("Page 2")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /Load older/ })); await tick();
  expect(screen.getByText("Fresh page 2")).toBeInTheDocument();
  expect(new URL(String(logRequests().at(-1)[0]), "http://localhost").searchParams.get("page")).toBe("2");
});

it("loads and paginates the server needs-response filter, then restores the ordinary inbox", async () => {
  let pendingAvailable = true;
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    if (url.searchParams.get("needsResponse") === "true") {
      return response({
        messages: pendingAvailable ? [inbound(`pending-${page}`, `Pending question ${page}`, `+1941555010${page}`)] : [],
        hasMore: pendingAvailable && page === 1,
        page,
      });
    }
    return response({ messages: [inbound("recent", "Recent ordinary message")], hasMore: false, page });
  };
  setup("/admin/communications?needsResponse=true"); await tick();
  expect(logRequests().at(-1)[0]).not.toContain("excludeHandled");
  expect(new URL(String(logRequests().at(-1)[0]), "http://localhost").searchParams.get("needsResponse")).toBe("true");
  expect(screen.getByText("Pending question 1")).toBeInTheDocument();
  expect(screen.queryByText("Recent ordinary message")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: /Load older/ })); await tick();
  const paged = new URL(String(logRequests().at(-1)[0]), "http://localhost");
  expect(paged.searchParams.get("needsResponse")).toBe("true");
  expect(paged.searchParams.get("page")).toBe("2");
  expect(screen.getByText("Pending question 2")).toBeInTheDocument();

  fireEvent.click(screen.getByText("Pending question 1"));
  expect(chatIsOpen()).toBe(true);
  pendingAvailable = false;
  await tick(30000);
  expect(new URL(String(logRequests().at(-1)[0]), "http://localhost").searchParams.get("needsResponse")).toBe("true");
  expect(chatIsOpen()).toBe(false);
  await pile("all");
  expect(new URL(String(logRequests().at(-1)[0]), "http://localhost").searchParams.has("needsResponse")).toBe(false);
  expect(screen.getByText("Recent ordinary message")).toBeInTheDocument();
});

it("updates the mounted inbox when badge navigation changes the route", async () => {
  render(<MemoryRouter initialEntries={["/admin/communications"]}>
    <Link to="/admin/communications?needsResponse=true">Pending badge</Link>
    <SmsTab active />
  </MemoryRouter>);
  await tick();
  fireEvent.click(screen.getByRole("link", { name: "Pending badge" })); await tick();
  expect(new URL(String(logRequests().at(-1)[0]), "http://localhost").searchParams.get("needsResponse")).toBe("true");
  await pile("all");
  expect(new URL(String(logRequests().at(-1)[0]), "http://localhost").searchParams.has("needsResponse")).toBe(false);
  fireEvent.click(screen.getByRole("link", { name: "Pending badge" })); await tick();
  expect(new URL(String(logRequests().at(-1)[0]), "http://localhost").searchParams.get("needsResponse")).toBe("true");
});

it("reads every text again when staff go from Needs reply to the Log", async () => {
  loadLog = (url) => url.searchParams.get("needsResponse") === "true"
    ? response({ messages: [inbound("pending", "Pending filtered question")], page: 1 })
    : response({ messages: [inbound("ordinary", "Ordinary log message")], page: 1 });
  setup(); await tick();
  await pile("unanswered");
  await pile("log");
  expect(new URL(String(logRequests().at(-1)[0]), "http://localhost").searchParams.has("needsResponse")).toBe(false);
  expect(screen.getByText("Ordinary log message")).toBeInTheDocument();
});

it("refreshes loaded unanswered pages without discarding a still-pending page-two thread", async () => {
  let pageTwoPending = true;
  let pageTwoFailure = false;
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    if (page === 2 && pageTwoFailure) return response({ error: "Unavailable" }, 503);
    return response({
      messages: page === 2 && !pageTwoPending
        ? []
        : [inbound(`pending-${page}`, `Pending page ${page}`, `+1941555010${page}`)],
      hasMore: page === 1 && pageTwoPending,
      page,
    });
  };
  setup(); await tick();
  await pile("unanswered");
  fireEvent.click(screen.getByRole("button", { name: /Load older/ })); await tick();
  fireEvent.click(screen.getByText("Pending page 2"));
  await tick(30000);
  expect(logRequests().slice(-2).map(([url]) => new URL(String(url), "http://localhost").searchParams.get("page"))).toEqual(["1", "2"]);
  expect(screen.getAllByText("Pending page 2").length).toBeGreaterThan(0);
  expect(chatIsOpen()).toBe(true);

  pageTwoFailure = true;
  await tick(30000);
  expect(screen.getAllByText("Pending page 2").length).toBeGreaterThan(0);

  pageTwoFailure = false;
  pageTwoPending = false;
  await tick(30000);
  expect(screen.queryByText("Pending page 2")).not.toBeInTheDocument();
  expect(chatIsOpen()).toBe(false);
});

it("closes an answered open thread after a complete loaded-page refresh even when older pages remain", async () => {
  let answered = false;
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    if (url.searchParams.get("needsResponse") !== "true") {
      return response({ messages: [inbound("ordinary", "Ordinary message")], hasMore: false, page });
    }
    if (url.searchParams.has("phone")) {
      return response({ messages: [], hasMore: false, page });
    }
    return response({
      messages: answered
        ? [{ ...inbound("other", "Another pending question", "+19415550101"), responseNeedsResponse: true }]
        : [{ ...inbound("selected", "Selected pending question"), responseNeedsResponse: true }],
      hasMore: true,
      page,
    });
  };
  setup(); await tick();
  await pile("unanswered");
  fireEvent.click(screen.getByText("Selected pending question"));
  expect(chatIsOpen()).toBe(true);

  answered = true;
  await tick(30000);

  expect(screen.queryByText("Selected pending question")).not.toBeInTheDocument();
  expect(chatIsOpen()).toBe(false);
  expect(screen.getByRole("button", { name: /Load older/ })).toBeInTheDocument();
});

it("keeps an open pending thread when a newer peer pushes it beyond the loaded prefix", async () => {
  let shifted = false;
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    const phone = url.searchParams.get("phone");
    if (url.searchParams.get("needsResponse") !== "true") {
      return response({ messages: [inbound("ordinary", "Ordinary message")], hasMore: false, page });
    }
    if (phone) {
      return response({
        messages: [{ ...inbound("selected", "Selected pending question refreshed"), responseNeedsResponse: true }],
        hasMore: false,
        page,
      });
    }
    return response({
      messages: shifted
        ? [{ ...inbound("newer", "Newer pending peer", "+19415550101"), responseNeedsResponse: true }]
        : [{ ...inbound("selected", "Selected pending question"), responseNeedsResponse: true }],
      hasMore: true,
      page,
    });
  };
  setup(); await tick();
  await pile("unanswered");
  fireEvent.change(searchBox(), { target: { value: "selected" } }); await tick();
  fireEvent.click(screen.getByText("Selected pending question"));

  shifted = true;
  await tick(30000);

  expect(screen.getAllByText("Selected pending question refreshed").length).toBeGreaterThan(0);
  expect(chatIsOpen()).toBe(true);
  const targeted = logRequests().map(([url]) => new URL(String(url), "http://localhost"))
    .find((url) => url.searchParams.has("phone"));
  expect(targeted.searchParams.get("phone")).toBe("+19415550100");
  expect(targeted.searchParams.get("needsResponse")).toBe("true");
  expect(targeted.searchParams.get("search")).toBe("selected");
});

it("keeps stale open-thread state and shows a recoverable error when peer confirmation fails", async () => {
  let shifted = false;
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    if (url.searchParams.get("needsResponse") !== "true") {
      return response({ messages: [inbound("ordinary", "Ordinary message")], hasMore: false, page });
    }
    if (url.searchParams.has("phone")) return response({ error: "Unavailable" }, 503);
    return response({
      messages: shifted
        ? [{ ...inbound("newer", "Newer pending peer", "+19415550101"), responseNeedsResponse: true }]
        : [{ ...inbound("selected", "Selected pending question"), responseNeedsResponse: true }],
      hasMore: true,
      page,
    });
  };
  setup(); await tick();
  await pile("unanswered");
  fireEvent.click(screen.getByText("Selected pending question"));

  shifted = true;
  await tick(30000);

  expect(screen.getAllByText("Selected pending question").length).toBeGreaterThan(0);
  expect(chatIsOpen()).toBe(true);
  expect(screen.getByRole("alert")).toHaveTextContent("last successful load");
});

it("refreshes every loaded unanswered page after a successful send", async () => {
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    return response({
      messages: [{
        ...inbound(`pending-${page}`, `Pending page ${page}`, `+1941555010${page}`),
        responseNeedsResponse: true,
      }],
      hasMore: page < 3,
      page,
    });
  };
  setup(); await tick();
  await pile("unanswered");
  fireEvent.click(screen.getByRole("button", { name: /Load older/ })); await tick();
  fireEvent.click(screen.getByText("Pending page 2"));
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "We can help" } });
  const beforeSend = logRequests().length;

  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();

  const refreshedPages = logRequests().slice(beforeSend)
    .map(([url]) => new URL(String(url), "http://localhost").searchParams.get("page"));
  expect(refreshedPages).toEqual(["1", "2"]);
});

it("restarts an unanswered search at page one after paginating another query", async () => {
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    return response({
      messages: [inbound(`pending-${page}`, `Pending page ${page}`, `+1941555010${page}`)],
      hasMore: page === 1,
      page,
    });
  };
  setup(); await tick();
  await pile("unanswered");
  fireEvent.click(screen.getByRole("button", { name: /Load older/ })); await tick();

  fireEvent.change(searchBox(), { target: { value: "gate" } });
  await tick();

  const searched = logRequests()
    .map(([url]) => new URL(String(url), "http://localhost"))
    .filter((url) => url.searchParams.get("search") === "gate");
  expect(searched).toHaveLength(1);
  expect(searched[0].searchParams.get("page")).toBe("1");
});

it("restores each conversation's own text and attachments when switching customers", async () => {
  messages.push(inbound("b", "Please check the lawn", "+19415550101"));
  const { container } = setup(); await tick();
  fireEvent.click(screen.getByText("Please check the gate"));
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  const field = screen.getByRole("textbox", { name: "Text message" });
  fireEvent.change(field, { target: { value: "Gate reply" } });
  fireEvent.click(screen.getByRole("button", { name: "Change" }));
  const sender = screen.getByRole("combobox", { name: "Send from" });
  const chosenLine = [...sender.options].find((option) => option.value && option.value !== line).value;
  fireEvent.change(sender, { target: { value: chosenLine } });
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(["test"], "gate.png", { type: "image/png" })] } });
  await tick();
  expect(screen.getByRole("button", { name: "Remove gate.png" })).toBeInTheDocument();
  back();
  fireEvent.click(screen.getByText("Please check the lawn"));
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  expect(field).toHaveValue("");
  expect(screen.queryByRole("button", { name: "Remove gate.png" })).not.toBeInTheDocument();
  fireEvent.change(field, { target: { value: "Lawn reply" } });
  back();
  fireEvent.click(screen.getByText("Please check the gate"));
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  expect(field).toHaveValue("Gate reply");
  expect(sender).toHaveValue(chosenLine);
  expect(screen.getByRole("button", { name: "Remove gate.png" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ to: "+19415550100", body: "Gate reply", replyToMessageId: "a", mediaUrls: [attachment.url] });
  back();
  fireEvent.click(screen.getByText("Please check the gate"));
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  expect(field).toHaveValue("");
  back();
  fireEvent.click(screen.getByText("Please check the lawn"));
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  expect(field).toHaveValue("Lawn reply");
});

it("does not carry a reply target into a manually changed recipient", async () => {
  setup(); await tick();
  fireEvent.click(screen.getByText("Please check the gate"));
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "Gate reply" } });
  fireEvent.change(screen.getByLabelText("Search by name or enter phone number"), { target: { value: "+19415550102" } });
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("");
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "New recipient reply" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ to: "+19415550102", body: "New recipient reply" });
  expect(JSON.parse(request[1].body)).not.toHaveProperty("replyToMessageId");
});

// The open chat's own Text button, not the one above the list.
const chatText = () => screen.getAllByRole("button", { name: "Text" }).find((button) => !button.classList.contains("staff-inbox-new-text"));
it.each(["text", "media"])("keeps a saved %s draft's sender and reply target together across lines", async (content) => {
  messages = [
    { ...inbound("request-a", "Request on original line"), messageType: "inbound" },
    { ...inbound("applicant-b", "Reply on recruiting line"), to: "+19412972606", messageType: "job_applicant_reply", createdAt: "2024-07-01T12:01:00Z" },
  ];
  const { container } = setup(); await tick();
  await pile("log");
  fireEvent.click(screen.getByText("Request on original line"));
  fireEvent.click(chatText());
  if (content === "text") fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "Keep this draft" } });
  else {
    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(["test"], "gate.png", { type: "image/png" })] } });
    await tick();
  }
  fireEvent.click(screen.getByText("Request on original line"));
  fireEvent.click(screen.getByText("Reply on recruiting line"));
  fireEvent.click(chatText());
  expect(screen.getByText(/Saved draft kept on its original sending number and reply target/)).toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(line);
  if (content === "text") expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("Keep this draft");
  else expect(screen.getByRole("button", { name: "Remove gate.png" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ fromNumber: line, replyToMessageId: "request-a" });
});

it("replies to a historical phone without attaching the customer's changed phone identity", async () => {
  messages = [{
    ...inbound("old-phone-question", "Question from the original phone"),
    customerId: null, customerName: "Ada Changed", responseNeedsResponse: true,
  }];
  setup("/admin/communications?needsResponse=true"); await tick();
  fireEvent.click(screen.getByText("Question from the original phone"));
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "Confirmed." } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  const payload = JSON.parse(request[1].body);
  expect(payload).toMatchObject({ to: "+19415550100", fromNumber: line, replyToMessageId: "old-phone-question" });
  expect(payload).not.toHaveProperty("customerId");
});

it("replies to the outstanding request on its own line after newer recruiting activity", async () => {
  messages = [
    { ...inbound("request-a", "Need help"), messageType: "inbound", customerId: "customer-a" },
    { ...inbound("applicant-b", "Applicant reply"), to: "+19412972606", messageType: "job_applicant_reply", customerId: "customer-a", createdAt: "2024-07-01T12:01:00Z" },
  ];
  setup(); await tick();
  await pile("unanswered");
  fireEvent.click(screen.getByText("Applicant reply"));
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(line);
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "We can help" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ fromNumber: line, to: "+19415550100", customerId: "customer-a", replyToMessageId: "request-a" });
});

it.each([false, true])("restores edited approvals with sender and approval authority (draft deep link: %s)", async (deepLink) => {
  const owner = `approval-owner-${deepLink}`;
  saveDraft(owner, savedApproval);
  window.history.replaceState({}, "", `/?phone=9415550100${deepLink ? "&draftId=approval-a" : ""}`);
  setupWithOwner(owner); await tick();
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("Edited approval reply");
  expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue("+19415550199");
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/drafts/approval-a/revise"));
  expect(request).toBeTruthy();
  expect(JSON.parse(request[1].body)).toEqual({ revisedResponse: "Edited approval reply", fromNumber: "+19415550199" });
  expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/communications/sms"))).toBe(false);
});

it("restores a contract link with the customer and send metadata that own it", async () => {
  const owner = "contract-draft-owner";
  const url = "https://example.invalid/contract/fixture";
  saveDraft(owner, { ...savedApproval, loadedMessageDraft: null, msgBody: `Please sign\n\n${url}`, insertedCustomerLinks: { contract: { url, recipientKey: "9415550100", customerId: "customer-a", contractId: "contract-a", immediateOnly: true } } });
  window.history.replaceState({}, "", "/?phone=9415550100");
  setupWithOwner(owner); await tick();
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue(`Please sign\n\n${url}`);
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ customerId: "customer-a", contractId: "contract-a", fromNumber: "+19415550199", body: `Please sign\n\n${url}` });
});

it("keeps a fixed customer profile separate from an inbox draft on a shared phone", async () => {
  const owner = "profile-draft-owner";
  saveDraft(owner, { ...savedApproval, loadedMessageDraft: null, selectedCustomerId: "another-customer", msgBody: "Another record's draft" });
  setupWithOwner(owner, { customer: { id: "profile-customer", phone: "+19415550100" }, customerMessages: [{ channel: "sms", contactPhone: "+19415550100", ourEndpointId: "+19415550199" }] });
  await tick();
  const field = screen.getByRole("textbox", { name: "Text message" });
  expect(field).toHaveValue("");
  fireEvent.change(field, { target: { value: "Profile reply" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  fireEvent.change(field, { target: { value: "Second profile reply" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const requests = fetch.mock.calls.filter(([url]) => String(url).endsWith("/communications/sms"));
  expect(requests).toHaveLength(2);
  for (const request of requests) expect(JSON.parse(request[1].body)).toMatchObject({ customerId: "profile-customer", fromNumber: "+19415550199" });
});

it("keeps a manually selected sending line when entering a new recipient", async () => {
  setup(); await tick();
  const sender = screen.getByRole("combobox", { name: "Send from" });
  const chosenLine = [...sender.options].find((option) => option.value && option.value !== line).value;
  fireEvent.change(sender, { target: { value: chosenLine } });
  fireEvent.change(screen.getByLabelText("Search by name or enter phone number"), { target: { value: "+19415550108" } });
  expect(sender).toHaveValue(chosenLine);
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "New conversation" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ to: "+19415550108", fromNumber: chosenLine });
});

it.each([true, false])("preserves a recovered profile sender and its lock state (locked: %s)", async (locked) => {
  const owner = `profile-sender-${locked}`;
  const profile = { id: "profile-customer", phone: "+19415550100" };
  const chosenLine = "+19412972606";
  const profileKey = JSON.stringify([profile.id, "9415550100"]);
  sessionStorage.setItem(SMS_DRAFT_STORAGE_KEY, JSON.stringify({ owners: { [owner]: { [profileKey]: {
    msgBody: "Recovered profile reply", fromNumber: chosenLine, selectedCustomerId: profile.id,
    threadLock: locked ? { contactPhone: profile.phone, ourNumber: chosenLine, label: "Saved line" } : null,
  } } } }));
  setupWithOwner(owner, { customer: profile, customerMessages: [{ channel: "sms", contactPhone: profile.phone, ourEndpointId: line }] });
  await tick();
  const sender = screen.getByRole("combobox", { name: "Send from" });
  expect(sender).toHaveValue(chosenLine);
  expect(sender.disabled).toBe(locked);
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("Recovered profile reply");
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ fromNumber: chosenLine, customerId: profile.id });
});

it("keeps a manual profile sender override when newer history arrives", async () => {
  const profile = { id: "manual-profile", phone: "+19415550100" };
  const history = [{ channel: "sms", contactPhone: profile.phone, ourEndpointId: line }];
  const view = render(<SmsTab active customer={profile} customerMessages={history} />, { wrapper: MemoryRouter });
  await tick();
  fireEvent.click(screen.getByRole("button", { name: "Change" }));
  const sender = screen.getByRole("combobox", { name: "Send from" });
  const chosenLine = [...sender.options].find((option) => option.value && option.value !== line).value;
  fireEvent.change(sender, { target: { value: chosenLine } });
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "Keep my sender" } });
  view.rerender(<SmsTab active customer={profile} customerMessages={[{ ...history[0], ourEndpointId: "+19415550197" }, ...history]} />);
  expect(sender).toHaveValue(chosenLine);
  expect(sender).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ fromNumber: chosenLine, body: "Keep my sender" });
});

it("requires an explicit sender for a new message without a saved line", async () => {
  setup(); await tick();
  fireEvent.change(screen.getByLabelText("Search by name or enter phone number"), { target: { value: "+19415550101" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "New conversation" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
  expect(screen.getByText("Choose a sending number before sending this message.")).toBeInTheDocument();
  expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/communications/sms"))).toHaveLength(0);
});

it.each([line, "+19412972606"])("keeps recovered sender, reply target, and override state on a call-log deep link from %s", async (queryLine) => {
  const owner = `call-log-draft-${queryLine}`;
  saveDraft(owner, { msgBody: "Saved reply", fromNumber: line, threadLock: null, attachments: [attachment], replyContext: { messageId: "a", messageType: "inbound", phone: "9415550100", customerId: null } });
  window.history.replaceState({}, "", `/?phone=%2B19415550100&fromNumber=${encodeURIComponent(queryLine)}`);
  setupWithOwner(owner); await tick();
  const sender = screen.getByRole("combobox", { name: "Send from" });
  expect(sender).toHaveValue(line);
  expect(sender).toBeEnabled();
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("Saved reply");
  expect(screen.getByRole("button", { name: "Remove gate.png" })).toBeInTheDocument();
  if (queryLine !== line) expect(screen.getByText(/Saved draft kept on its original sending number and reply target/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ fromNumber: line, replyToMessageId: "a", mediaUrls: [attachment.url] });
});

// The web-only line is on no picker (REPLY_LINE_NUMBERS): a Text from a
// call to it must still reply from it, or the conversation splits.
it("a Text for a call to the web-only reply line sends from that line", async () => {
  const webLine = "+19412542617";
  window.history.replaceState({}, "", `/?phone=%2B19415550100&fromNumber=${encodeURIComponent(webLine)}`);
  setup(); await tick();
  const sender = screen.getByRole("combobox", { name: "Send from" });
  expect(sender).toHaveValue(webLine);
  expect(sender).toHaveDisplayValue("Main site web-only line");
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "Thanks for calling" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ fromNumber: webLine, to: "+19415550100", body: "Thanks for calling" });
});

it.each([
  ["keeps the web-only line", null],
  ["picks another line", line],
])("after Override the select shows the line Send uses: %s", async (_case, picked) => {
  const webLine = "+19412542617";
  window.history.replaceState({}, "", `/?phone=%2B19415550100&fromNumber=${encodeURIComponent(webLine)}`);
  setup(); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Change" })); await tick();
  const sender = screen.getByRole("combobox", { name: "Send from" });
  expect(sender).toBeEnabled();
  expect(sender).toHaveValue(webLine);
  expect(sender).toHaveDisplayValue("Main site web-only line");
  if (picked) {
    fireEvent.change(sender, { target: { value: picked } }); await tick();
    expect(sender).toHaveValue(picked);
    // The web-only line is offered only while it is the line in use.
    expect(within(sender).queryByRole("option", { name: "Main site web-only line" })).not.toBeInTheDocument();
  }
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "Thanks for calling" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ fromNumber: picked || webLine, to: "+19415550100" });
});

it.each([23, 24])("checks restored attachment expiry at send time (%s hours old)", async (ageHours) => {
  const owner = `attachment-owner-${ageHours}`;
  const media = { ...attachment, key: `sms-attachments/${Date.now() - ageHours * 60 * 60 * 1000}-fixture-gate.png` };
  saveDraft(owner, { msgBody: "Gate photo", fromNumber: line, attachments: [media] });
  window.history.replaceState({}, "", "/?phone=9415550100");
  setupWithOwner(owner); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const smsRequests = () => fetch.mock.calls.filter(([url]) => String(url).endsWith("/communications/sms"));
  if (ageHours === 23) {
    expect(smsRequests()).toHaveLength(1);
    expect(JSON.parse(smsRequests()[0][1].body).mediaUrls).toEqual([media.url]);
    return;
  }
  expect(smsRequests()).toHaveLength(0);
  expect(screen.getByText("An attachment has expired. Remove it and attach it again before sending.")).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("Gate photo");
  fireEvent.click(screen.getByRole("button", { name: "Remove gate.png" }));
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  expect(smsRequests()).toHaveLength(1);
  expect(JSON.parse(smsRequests()[0][1].body).body).toBe("Gate photo");
});


it("keeps a recovered draft bound to its customer when another customer shares the phone", async () => {
  const owner = "shared-phone-customer-owner";
  saveDraft(owner, { msgBody: "Reply for property A", fromNumber: line, selectedCustomerId: "customer-a", attachments: [attachment], replyContext: { messageId: "request-a", phone: "9415550100", customerId: "customer-a" } });
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/admin/customers?")
    ? response({ customers: [{ id: "customer-b", first_name: "Property", last_name: "B", phone: "+19415550100" }] }) : originalFetch(url, options));
  setupWithOwner(owner); await tick();
  fireEvent.change(screen.getByLabelText("Search by name or enter phone number"), { target: { value: "Property" } }); await tick();
  fireEvent.click(screen.getByText("Property B")); await tick();
  expect(screen.getByText(/Saved draft kept with its original customer/)).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("Reply for property A");
  expect(screen.getByRole("button", { name: "Remove gate.png" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ customerId: "customer-a", replyToMessageId: "request-a", mediaUrls: [attachment.url] });
});

it("drops an unverifiable recovered agent selection while retaining the editable reply", async () => {
  const owner = "failed-agent-lookup-owner";
  saveDraft(owner, { msgBody: "My edited reply", fromNumber: line, selectedAgentDraft: { decisionId: "stale-decision", suggestedMessage: "Original suggestion" } });
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/communications/agent-draft?")
    ? response({ error: "Unavailable" }, 503) : originalFetch(url, options));
  setupWithOwner(owner); await tick();
  fireEvent.change(screen.getByLabelText("Search by name or enter phone number"), { target: { value: "+19415550100" } }); await tick();
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("My edited reply");
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).not.toHaveProperty("agentDecisionId");
  expect(JSON.parse(request[1].body)).toMatchObject({ body: "My edited reply", fromNumber: line });
});


it("shows the translation of a text in another language and sends the suggested reply as an ordinary staff message", async () => {
  const owner = "translation-assist-owner";
  saveDraft(owner, { msgBody: "", fromNumber: line });
  window.history.replaceState({}, "", "/?phone=9415550100");
  const translation = { trialId: 7, customerId: "customer-a", language: "Spanish", inboundOriginal: "¿A qué hora vienen el martes?", inboundEnglish: "What time are you coming on Tuesday?", replyEnglish: "Your visit is Tuesday, Oct 6, 1:00 PM - 3:00 PM.", replyTranslated: "Su visita es el martes 6 de oct, 13:00 - 15:00.", heldReason: null };
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/communications/agent-draft?")
    ? response({ draft: null, translation }) : originalFetch(url, options));
  setupWithOwner(owner, { customer: { id: "customer-a", phone: "+19415550100" }, customerMessages: [{ channel: "sms", contactPhone: "+19415550100", ourEndpointId: line }] }); await tick();
  expect(screen.getByText("Customer wrote in Spanish")).toBeInTheDocument();
  expect(screen.getByText("What time are you coming on Tuesday?")).toBeInTheDocument();
  expect(screen.getByText("Your visit is Tuesday, Oct 6, 1:00 PM - 3:00 PM.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Use Reply" }));
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue(translation.replyTranslated);
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  // the trial rides along so the server can refuse a reply that went stale after the card was read
  expect(JSON.parse(request[1].body)).toMatchObject({ body: translation.replyTranslated, messageType: "manual", translationTrialId: 7 });
  expect(JSON.parse(request[1].body)).not.toHaveProperty("agentDraft");
  expect(JSON.parse(request[1].body)).not.toHaveProperty("agentDecisionId");
  expect(screen.queryByTestId("translation-assist")).not.toBeInTheDocument();
});

it("any edit to the suggested reply detaches its trial: the text is then the staff member's own", async () => {
  const owner = "translation-edited-owner";
  const translation = { trialId: 12, customerId: "customer-a", language: "Spanish", inboundEnglish: "Which day?", replyEnglish: "Tuesday.", replyTranslated: "El martes.", heldReason: null };
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/communications/agent-draft?")
    ? response({ draft: null, translation }) : originalFetch(url, options));
  setupWithOwner(owner, { customer: { id: "customer-a", phone: "+19415550100" }, customerMessages: [{ channel: "sms", contactPhone: "+19415550100", ourEndpointId: line }] }); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Use Reply" }));
  const field = screen.getByRole("textbox", { name: "Text message" });
  fireEvent.change(field, { target: { value: "El miércoles." } }); await tick(10);
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ body: "El miércoles." });
  expect(JSON.parse(request[1].body)).not.toHaveProperty("translationTrialId");
});

it("Use Reply switches a deferred send back to Now (a suggested reply is never scheduled)", async () => {
  const owner = "translation-timing-owner";
  const translation = { trialId: 14, customerId: "customer-a", language: "Spanish", inboundEnglish: "Which day?", replyEnglish: "Tuesday.", replyTranslated: "El martes.", heldReason: null };
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/communications/agent-draft?")
    ? response({ draft: null, translation }) : originalFetch(url, options));
  saveDraft(owner, { msgBody: "", fromNumber: line, selectedCustomerId: "customer-a", sendTiming: "tomorrow" });
  window.history.replaceState({}, "", "/?phone=9415550100");
  setupWithOwner(owner); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Use Reply" })); await tick(10);
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/communications/schedule-sms"))).toBe(false);
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ body: "El martes.", translationTrialId: 14 });
});

it("offers no Use Reply while an approval draft is loaded (that Send would skip the re-check)", async () => {
  const owner = "translation-approval-owner";
  saveDraft(owner, savedApproval);
  window.history.replaceState({}, "", "/?phone=9415550100");
  const translation = { trialId: 13, customerId: "customer-a", language: "Spanish", inboundEnglish: "Which day?", replyEnglish: "Tuesday.", replyTranslated: "El martes.", heldReason: null };
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/communications/agent-draft?")
    ? response({ draft: null, translation }) : originalFetch(url, options));
  setupWithOwner(owner); await tick();
  expect(screen.getByText("Which day?")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Use Reply" })).not.toBeInTheDocument();
});

it("drops the suggested reply when its time is up and keeps the translation", async () => {
  const owner = "translation-expiry-owner";
  const translation = { trialId: 10, customerId: "customer-a", language: "Spanish", inboundEnglish: "Which day is my visit?", replyEnglish: "Your visit is Tuesday, Oct 6.", replyTranslated: "Su visita es el martes 6 de oct.", heldReason: null, replyExpiresAt: new Date(Date.now() - 1000).toISOString() };
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/communications/agent-draft?")
    ? response({ draft: null, translation }) : originalFetch(url, options));
  setupWithOwner(owner, { customer: { id: "customer-a", phone: "+19415550100" } }); await tick();
  await tick(10);
  expect(screen.getByText("Which day is my visit?")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Use Reply" })).not.toBeInTheDocument();
  expect(screen.getByText(/No suggested reply\. The suggested reply is out of date\./)).toBeInTheDocument();
});

it("asks again while the translation of a just-arrived text is still being checked", async () => {
  const owner = "translation-pending-owner";
  const ready = { trialId: 11, customerId: "customer-a", language: "Spanish", inboundEnglish: "Can you come Friday?", replyEnglish: null, replyTranslated: null, heldReason: "The reply did not pass every check." };
  let reads = 0;
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/communications/agent-draft?")
    ? response({ draft: null, translation: ++reads === 1 ? { pending: true, customerId: "customer-a" } : ready }) : originalFetch(url, options));
  setupWithOwner(owner, { customer: { id: "customer-a", phone: "+19415550100" } }); await tick();
  expect(screen.queryByTestId("translation-assist")).not.toBeInTheDocument();
  await tick(15000); await tick();
  expect(screen.getByText("Can you come Friday?")).toBeInTheDocument();
});

it("a held translation shows the English and the reason, with no reply to use", async () => {
  const owner = "translation-held-owner";
  window.history.replaceState({}, "", "/?phone=9415550100");
  const translation = { trialId: 8, customerId: "customer-a", language: "Portuguese", inboundOriginal: "Quero cancelar meu plano.", inboundEnglish: "I want to cancel my plan.", replyEnglish: null, replyTranslated: null, heldReason: "The translated reply did not read back the same as the English." };
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/communications/agent-draft?")
    ? response({ draft: null, translation }) : originalFetch(url, options));
  setupWithOwner(owner, { customer: { id: "customer-a", phone: "+19415550100" } }); await tick();
  expect(screen.getByText("I want to cancel my plan.")).toBeInTheDocument();
  expect(screen.getByText(/No suggested reply\. The translated reply did not read back/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Use Reply" })).not.toBeInTheDocument();
});

it("never shows a translation read for a different customer", async () => {
  const owner = "translation-other-customer-owner";
  window.history.replaceState({}, "", "/?phone=9415550100");
  const translation = { trialId: 9, customerId: "someone-else", language: "Spanish", inboundEnglish: "Not this customer's text", replyEnglish: "x", replyTranslated: "y", heldReason: null };
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/communications/agent-draft?")
    ? response({ draft: null, translation }) : originalFetch(url, options));
  setupWithOwner(owner, { customer: { id: "customer-a", phone: "+19415550100" } }); await tick();
  expect(screen.queryByTestId("translation-assist")).not.toBeInTheDocument();
});

it("discards an Agent Review selection before sending a fresh message", async () => {
  const owner = "discard-agent-draft-owner";
  const selectedAgentDraft = { decisionId: "decision-a", suggestedMessage: "Agent suggestion" };
  saveDraft(owner, { msgBody: selectedAgentDraft.suggestedMessage, fromNumber: line, selectedAgentDraft });
  window.history.replaceState({}, "", "/?phone=9415550100");
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/communications/agent-draft?")
    ? response({ draft: selectedAgentDraft }) : originalFetch(url, options));
  setupWithOwner(owner); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Discard agent draft" }));
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("");
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "Fresh reply" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ body: "Fresh reply" });
  expect(JSON.parse(request[1].body)).not.toHaveProperty("agentDecisionId");
});


it("leaves a recovered approval and clears its metadata before composing a fresh message", async () => {
  const owner = "discard-approval-owner";
  saveDraft(owner, { ...savedApproval, attachments: [attachment], replyContext: { messageId: "old-reply", phone: "9415550100", customerId: "customer-a" }, sendTiming: "tomorrow", insertedCustomerLinks: { contract: { url: "https://example.invalid/contract", contractId: "old-contract" } } });
  window.history.replaceState({}, "", "/?phone=9415550100&draftId=approval-a");
  const view = setupWithOwner(owner); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Leave approval draft" })); await tick();
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("");
  expect(screen.queryByRole("button", { name: "Remove gate.png" })).not.toBeInTheDocument();
  expect(window.location.search).not.toContain("draftId");
  view.unmount();
  setupWithOwner(owner); await tick();
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("");
  fireEvent.change(screen.getByRole("combobox", { name: "Send from" }), { target: { value: line } });
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "Fresh reply" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick();
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
  expect(JSON.parse(request[1].body)).toMatchObject({ body: "Fresh reply" });
  expect(JSON.parse(request[1].body)).not.toHaveProperty("replyToMessageId");
  expect(JSON.parse(request[1].body)).not.toHaveProperty("contractId");
  expect(fetch.mock.calls.some(([url]) => /drafts\/approval-a\/(approve|revise)/.test(String(url)))).toBe(false);
});


it("does not restore a left approval when its pending lookup finishes", async () => {
  const owner = "discard-pending-approval-owner";
  saveDraft(owner, savedApproval);
  window.history.replaceState({}, "", "/?phone=9415550100&draftId=approval-a");
  let resolveDraft;
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).endsWith("/drafts/approval-a")
    ? new Promise((resolve) => { resolveDraft = resolve; }) : originalFetch(url, options));
  setupWithOwner(owner); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Leave approval draft" }));
  await act(async () => resolveDraft(response({ id: "approval-a", draftResponse: "Late approval", recipientPhone: "+19415550100", resolvedFromNumber: "+19415550199" })));
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("");
});


it.each([null, { id: "another-approval", draftResponse: "Earlier approval", recipientPhone: "+19415550100", fromNumber: line }])("keeps an occupied draft intact when a different approval link opens (%s)", async (loadedMessageDraft) => {
  const owner = `occupied-approval-${loadedMessageDraft?.id || "manual"}`;
  saveDraft(owner, { msgBody: "Keep my work", fromNumber: line, selectedCustomerId: "customer-a", loadedMessageDraft, attachments: [attachment], replyContext: { messageId: "original-reply", phone: "9415550100", customerId: "customer-a" } });
  window.history.replaceState({}, "", "/?phone=9415550100&draftId=approval-a");
  setupWithOwner(owner); await tick();
  expect(screen.getByText(/Your saved draft was kept/)).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("Keep my work");
  expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(line);
  expect(screen.getByRole("button", { name: "Remove gate.png" })).toBeInTheDocument();
  const stored = JSON.parse(sessionStorage.getItem(SMS_DRAFT_STORAGE_KEY)).owners[owner]["9415550100"];
  expect(stored.loadedMessageDraft).toEqual(loadedMessageDraft);
  expect(stored.replyContext.messageId).toBe("original-reply");
});

it("shows Analyze photos for an admin operator with an inbound photo on the OPEN thread", async () => {
  // canAnalyzePhotos gates the button's whole render on admin role AND at
  // least one analyzable photo in the ACTIVE thread — analyzablePhotos is
  // [] until a thread is opened (activeThread stays null on the threads
  // list), so this needs both a fixture message with media AND opening it.
  const photoPhone = "+19415550600";
  messages = [{
    id: "photo-admin-visible", from: photoPhone, to: line, direction: "inbound", body: "A photo",
    isRead: true, createdAt: "2024-07-01T12:00:00Z", customerId: "customer-visible",
    media: [{ key: "sms-media/inbound/visible", url: "https://signed.example/visible", contentType: "image/jpeg" }],
  }];
  setupWithOwner("admin-analyze-photos"); await tick();
  fireEvent.click(screen.getByText(photoPhone));
  fireEvent.focus(screen.getByRole("textbox", { name: "Text message" }));
  expect(screen.getByRole("button", { name: "Analyze photos" })).toBeInTheDocument();
});

it("hides Analyze photos for an admin operator when the open thread has no inbound photos", async () => {
  setupWithOwner("admin-analyze-photos-no-photos"); await tick();
  fireEvent.click(screen.getByText("Please check the gate"));
  fireEvent.focus(screen.getByRole("textbox", { name: "Text message" }));
  expect(screen.queryByRole("button", { name: "Analyze photos" })).not.toBeInTheDocument();
});

it.each([["shows", "a customer", "customer-visible"], ["hides", "an unknown number", null]])("%s Analyze photos for a technician when the photo is from %s", async (shown, _who, customerId) => {
  const photoPhone = "+19415550600";
  messages = [{
    id: "photo-technician", from: photoPhone, to: line, direction: "inbound", body: "A photo",
    isRead: true, createdAt: "2024-07-01T12:00:00Z", customerId,
    media: [{ key: "sms-media/inbound/visible", url: "https://signed.example/visible", contentType: "image/jpeg" }],
  }];
  render(<MemoryRouter><Routes><Route element={<Outlet context={{ user: { id: "tech-1", role: "technician" } }} />}><Route path="*" element={<SmsTab active />} /></Route></Routes></MemoryRouter>);
  await tick();
  fireEvent.click(screen.getByText(photoPhone));
  fireEvent.focus(screen.getByRole("textbox", { name: "Text message" }));
  expect(screen.queryAllByRole("button", { name: "Analyze photos" })).toHaveLength(shown === "shows" ? 1 : 0);
});

it("blocks submit when the selected photos belong to different customers", async () => {
  const photoPhone = "+19415550300";
  messages = [
    {
      id: "photo-a", from: photoPhone, to: line, direction: "inbound", body: "First customer's photo",
      isRead: true, createdAt: "2024-07-01T12:00:00Z", customerId: "customer-aaa",
      media: [{ key: "sms-media/inbound/aaa", url: "https://signed.example/aaa", contentType: "image/jpeg" }],
    },
    {
      id: "photo-b", from: photoPhone, to: line, direction: "inbound", body: "Second customer's photo",
      isRead: true, createdAt: "2024-07-01T12:05:00Z", customerId: "customer-bbb",
      media: [{ key: "sms-media/inbound/bbb", url: "https://signed.example/bbb", contentType: "image/jpeg" }],
    },
  ];
  setupWithOwner("mixed-customer-owner"); await tick();
  fireEvent.click(screen.getByText(photoPhone));
  fireEvent.focus(screen.getByRole("textbox", { name: "Text message" }));
  fireEvent.click(screen.getByRole("button", { name: "Analyze photos" }));
  // photo-b (newest) starts pre-checked; check photo-a too so the selection
  // spans both customer-aaa and customer-bbb.
  const checkboxes = screen.getAllByRole("checkbox");
  expect(checkboxes).toHaveLength(2);
  fireEvent.click(checkboxes[1]);
  fireEvent.click(screen.getByRole("button", { name: "Run analysis" }));
  expect(screen.getByText("Selected photos belong to different customers — pick photos from one customer.")).toBeInTheDocument();
  expect(fetch.mock.calls.some(([url]) => String(url).includes("/photo-assessments/"))).toBe(false);
});

it("blocks submit when a linked photo is mixed with an UNLINKED one (null customerId) — null is a distinct owner, not \"no opinion\"", async () => {
  const photoPhone = "+19415550700";
  messages = [
    {
      id: "photo-linked", from: photoPhone, to: line, direction: "inbound", body: "Linked customer's photo",
      isRead: true, createdAt: "2024-07-01T12:00:00Z", customerId: "customer-linked",
      media: [{ key: "sms-media/inbound/linked", url: "https://signed.example/linked", contentType: "image/jpeg" }],
    },
    {
      id: "photo-unlinked", from: photoPhone, to: line, direction: "inbound", body: "Unlinked sender's photo",
      isRead: true, createdAt: "2024-07-01T12:05:00Z", // no customerId — unlinked conversation
      media: [{ key: "sms-media/inbound/unlinked", url: "https://signed.example/unlinked", contentType: "image/jpeg" }],
    },
  ];
  setupWithOwner("linked-unlinked-owner"); await tick();
  fireEvent.click(screen.getByText(photoPhone));
  fireEvent.focus(screen.getByRole("textbox", { name: "Text message" }));
  fireEvent.click(screen.getByRole("button", { name: "Analyze photos" }));
  // photo-unlinked (newest) starts pre-checked; check photo-linked too so
  // the selection spans a linked customer AND an unlinked (null) one.
  const checkboxes = screen.getAllByRole("checkbox");
  expect(checkboxes).toHaveLength(2);
  fireEvent.click(checkboxes[1]);
  fireEvent.click(screen.getByRole("button", { name: "Run analysis" }));
  expect(screen.getByText("Selected photos belong to different customers — pick photos from one customer.")).toBeInTheDocument();
  expect(fetch.mock.calls.some(([url]) => String(url).includes("/photo-assessments/"))).toBe(false);
});

it("a successful Analyze photos submit navigates to the new assessment and closes the dialog", async () => {
  const photoPhone = "+19415550400";
  messages = [{
    id: "photo-solo", from: photoPhone, to: line, direction: "inbound", body: "A single photo",
    isRead: true, createdAt: "2024-07-01T12:00:00Z", customerId: "customer-solo",
    media: [{ key: "sms-media/inbound/solo", url: "https://signed.example/solo", contentType: "image/jpeg" }],
  }];
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/photo-assessments/")
    ? response({ success: true, id: "assessment-789", type: "lawn" }, 201)
    : originalFetch(url, options));
  setupWithOwner("analyze-photos-success"); await tick();
  fireEvent.click(screen.getByText(photoPhone));
  fireEvent.focus(screen.getByRole("textbox", { name: "Text message" }));
  fireEvent.click(screen.getByRole("button", { name: "Analyze photos" }));
  fireEvent.click(screen.getByRole("button", { name: "Run analysis" })); await tick();
  expect(mockNavigate).toHaveBeenCalledWith("/admin/lawn-assessments?open=lawn:assessment-789");
  expect(screen.queryByText("Analyze photos from this thread")).not.toBeInTheDocument();
});

it("a failed Analyze photos submit keeps the dialog open with the server's error and never navigates", async () => {
  const photoPhone = "+19415550500";
  messages = [{
    id: "photo-solo-2", from: photoPhone, to: line, direction: "inbound", body: "A single photo",
    isRead: true, createdAt: "2024-07-01T12:00:00Z", customerId: "customer-solo-2",
    media: [{ key: "sms-media/inbound/solo2", url: "https://signed.example/solo2", contentType: "image/jpeg" }],
  }];
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/photo-assessments/")
    ? response({ error: "At least one photo is required" }, 400)
    : originalFetch(url, options));
  setupWithOwner("analyze-photos-failure"); await tick();
  fireEvent.click(screen.getByText(photoPhone));
  fireEvent.focus(screen.getByRole("textbox", { name: "Text message" }));
  fireEvent.click(screen.getByRole("button", { name: "Analyze photos" }));
  fireEvent.click(screen.getByRole("button", { name: "Run analysis" })); await tick();
  expect(screen.getByText("At least one photo is required")).toBeInTheDocument();
  expect(screen.getByText("Analyze photos from this thread")).toBeInTheDocument();
  expect(mockNavigate).not.toHaveBeenCalled();
});

it("Analyze photos offers Tree & shrub and posts a tree_shrub assessment, then deep-links to it", async () => {
  const photoPhone = "+19415550800";
  messages = [{
    id: "photo-hedge", from: photoPhone, to: line, direction: "inbound", body: "Hedge photo",
    isRead: true, createdAt: "2024-07-01T12:00:00Z", customerId: "customer-hedge",
    media: [{ key: "sms-media/inbound/hedge", url: "https://signed.example/hedge", contentType: "image/jpeg" }],
  }];
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => String(url).includes("/photo-assessments/")
    ? response({ success: true, id: "assessment-ts1", type: "tree_shrub" }, 201)
    : originalFetch(url, options));
  setupWithOwner("analyze-photos-tree-shrub"); await tick();
  fireEvent.click(screen.getByText(photoPhone));
  fireEvent.focus(screen.getByRole("textbox", { name: "Text message" }));
  fireEvent.click(screen.getByRole("button", { name: "Analyze photos" }));
  const dialog = screen.getByRole("dialog", { name: "Analyze photos from this thread" });
  const typeSelect = within(dialog).getByDisplayValue("Lawn assessment");
  expect(within(typeSelect).getByRole("option", { name: "Tree & shrub assessment" })).toHaveValue("tree_shrub");
  fireEvent.change(typeSelect, { target: { value: "tree_shrub" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Run analysis" })); await tick();
  const [postUrl, postInit] = fetch.mock.calls.find(([url]) => String(url).includes("/photo-assessments/"));
  expect(String(postUrl)).toMatch(/\/admin\/photo-assessments\/tree_shrub$/);
  expect(JSON.parse(postInit.body).message_photos).toEqual([{ message_id: "photo-hedge", key: "sms-media/inbound/hedge" }]);
  expect(mockNavigate).toHaveBeenCalledWith("/admin/lawn-assessments?open=tree_shrub:assessment-ts1");
});

// Alert deep links: the sms_reply bell opens ?thread=<customerId> for a known
// sender and ?message=<MessageSid> for an unknown one (no phone in a link).
// Either must open the conversation even when it is not in the loaded page.
const inboundFrom = (id, body, phone, extra = {}) => ({ ...inbound(id, body, phone), ...extra });
const logFor = (byQuery) => (url) => response({ messages: byQuery(url.searchParams), hasMore: false, page: 1 });
const openedConversation = () => screen.queryByRole("button", { name: "Text" });

it("opens a thread deep link for a customer beyond the loaded page by fetching that customer's messages", async () => {
  const loaded = inboundFrom("l", "Newer text from someone else", "+19415550111", { customerId: "cust-other", customerName: "Other Person" });
  const older = inboundFrom("t", "Gate is stuck again", "+19415550122", { customerId: "cust-target", customerName: "Target Person" });
  loadLog = logFor((q) => (q.get("customerId") === "cust-target" ? [older] : [loaded]));
  window.history.replaceState({}, "", "/?thread=cust-target");
  setup(); await tick();
  expect(logRequests().some(([url]) => String(url).includes("customerId=cust-target"))).toBe(true);
  expect(openedConversation()).toBeInTheDocument();
  expect(screen.getAllByText("Gate is stuck again").length).toBeGreaterThan(0);
  expect(screen.queryByText("Newer text from someone else")).not.toBeInTheDocument();
});

it("opens a thread deep link for a customer already in the loaded page without another fetch", async () => {
  const mine = inboundFrom("m", "Already loaded text", "+19415550133", { customerId: "cust-here", customerName: "Here Person" });
  loadLog = logFor(() => [mine]);
  window.history.replaceState({}, "", "/?thread=cust-here");
  setup(); await tick();
  expect(openedConversation()).toBeInTheDocument();
  expect(logRequests().some(([url]) => String(url).includes("customerId="))).toBe(false);
});

it("opens an unknown sender's message deep link by the message id, with no phone number in the request", async () => {
  const loaded = inboundFrom("l", "Newer text from someone else", "+19415550111", { customerId: "cust-other", customerName: "Other Person" });
  const stranger = inboundFrom("s", "Is this the pest company?", "+19415550144");
  loadLog = logFor((q) => (q.get("twilioSid") === "SMsynthetic1" ? [stranger] : [loaded]));
  window.history.replaceState({}, "", "/?message=SMsynthetic1");
  setup(); await tick();
  const lookup = logRequests().find(([url]) => String(url).includes("twilioSid=SMsynthetic1"));
  expect(lookup).toBeDefined();
  expect(String(lookup[0])).not.toContain("19415550144");
  expect(openedConversation()).toBeInTheDocument();
  expect(screen.getAllByText("Is this the pest company?").length).toBeGreaterThan(0);
});

it("stays on the list when a deep link names a conversation that is not there", async () => {
  loadLog = logFor(() => []);
  window.history.replaceState({}, "", "/?message=SMgone");
  setup(); await tick();
  expect(openedConversation()).not.toBeInTheDocument();
});

it("scrolls to and marks the message the alert was about, not the newest one, when a later message has arrived", async () => {
  const scrolled = [];
  Element.prototype.scrollIntoView = vi.fn(function scroll() { scrolled.push(this.id); });
  const alerted = inboundFrom("m-alerted", "The gate is stuck", "+19415550155", { customerId: "cust-x", customerName: "X Person", twilioSid: "SMalerted", createdAt: "2024-07-01T12:00:00Z" });
  const later = inboundFrom("m-later", "Never mind, fixed", "+19415550155", { customerId: "cust-x", customerName: "X Person", twilioSid: "SMlater", createdAt: "2024-07-01T12:05:00Z" });
  loadLog = logFor(() => [later, alerted]);
  window.history.replaceState({}, "", "/?thread=cust-x&message=SMalerted");
  const { container } = setup(); await tick();
  expect(openedConversation()).toBeInTheDocument();
  expect(scrolled).toEqual(["sms-message-m-alerted"]);
  expect(container.querySelector("#sms-message-m-alerted .ring-2")).not.toBeNull();
  expect(container.querySelector("#sms-message-m-later .ring-2")).toBeNull();
  await tick(3500); // the mark is brief
  expect(container.querySelector("#sms-message-m-alerted .ring-2")).toBeNull();
});

it("focuses the SMS reply textarea and clears focus=reply when opened from a bell Reply jump", async () => {
  const alerted = inboundFrom("m-focus", "Can we move to Friday?", "+19415550159", { customerId: "cust-focus", customerName: "Focus Person", twilioSid: "SMfocus", createdAt: "2024-07-01T12:00:00Z" });
  loadLog = logFor(() => [alerted]);
  window.history.replaceState({}, "", "/?thread=cust-focus&message=SMfocus&focus=reply");
  const { container } = setup(); await tick();
  expect(openedConversation()).toBeInTheDocument();
  const textarea = container.querySelector('textarea[name="smsMessage"]');
  expect(textarea).not.toBeNull();
  expect(document.activeElement).toBe(textarea);
  expect(new URLSearchParams(window.location.search).get("focus")).toBeNull();
});

it("falls back to the newest message when the alerted message id is not in the thread", async () => {
  const scrolled = [];
  Element.prototype.scrollIntoView = vi.fn(function scroll() { scrolled.push(this.id); });
  const older = inboundFrom("m-old", "Older text", "+19415550156", { customerId: "cust-y", customerName: "Y Person", twilioSid: "SMold", createdAt: "2024-07-01T12:00:00Z" });
  const newest = inboundFrom("m-new", "Newest text", "+19415550156", { customerId: "cust-y", customerName: "Y Person", twilioSid: "SMnew", createdAt: "2024-07-01T12:05:00Z" });
  loadLog = logFor(() => [newest, older]);
  window.history.replaceState({}, "", "/?thread=cust-y&message=SMgone");
  setup(); await tick();
  expect(scrolled).toEqual(["sms-message-m-new"]);
});

it("scrolls an unknown sender's deep link to the alerted message too", async () => {
  const scrolled = [];
  Element.prototype.scrollIntoView = vi.fn(function scroll() { scrolled.push(this.id); });
  const first = inboundFrom("s-first", "Hello?", "+19415550157", { twilioSid: "SMfirst", createdAt: "2024-07-01T12:00:00Z" });
  const second = inboundFrom("s-second", "Anyone there?", "+19415550157", { twilioSid: "SMsecond", createdAt: "2024-07-01T12:05:00Z" });
  loadLog = logFor((q) => (q.get("twilioSid") === "SMfirst" ? [second, first] : []));
  window.history.replaceState({}, "", "/?message=SMfirst");
  setup(); await tick();
  expect(scrolled).toEqual(["sms-message-s-first"]);
});

it("asks the log for the customer AND the sid together, so an alerted message older than the loaded page is recovered", async () => {
  const scrolled = [];
  Element.prototype.scrollIntoView = vi.fn(function scroll() { scrolled.push(this.id); });
  const other = inboundFrom("o", "Newer text from someone else", "+19415550111", { customerId: "cust-other", customerName: "Other Person" });
  const newer = inboundFrom("z-newer", "Later follow-up", "+19415550166", { customerId: "cust-z", customerName: "Z Person", twilioSid: "SMnewer", createdAt: "2024-07-01T12:05:00Z" });
  const anchor = inboundFrom("z-anchor", "Original alert text", "+19415550166", { customerId: "cust-z", customerName: "Z Person", twilioSid: "SM+odd/sid=1", createdAt: "2024-07-01T12:00:00Z" });
  loadLog = logFor((q) => (q.get("customerId") === "cust-z" ? [newer, anchor] : [other]));
  window.history.replaceState({}, "", `/?thread=cust-z&message=${encodeURIComponent("SM+odd/sid=1")}`);
  setup(); await tick();
  const lookup = logRequests().find(([url]) => String(url).includes("customerId=cust-z"));
  expect(lookup).toBeDefined();
  expect(new URL(String(lookup[0]), "http://localhost").searchParams.get("twilioSid")).toBe("SM+odd/sid=1");
  expect(scrolled).toEqual(["sms-message-z-anchor"]);
});

it("fetches the anchor when the customer's thread is loaded but the alerted message is not among its messages, merging rather than replacing", async () => {
  const scrolled = [];
  Element.prototype.scrollIntoView = vi.fn(function scroll() { scrolled.push(this.id); });
  const loadedOnly = inboundFrom("w-new", "Newest loaded text", "+19415550177", { customerId: "cust-w", customerName: "W Person", twilioSid: "SMw2", createdAt: "2024-07-01T12:05:00Z" });
  const old = inboundFrom("w-old", "Old alerted text", "+19415550177", { customerId: "cust-w", customerName: "W Person", twilioSid: "SMw1", createdAt: "2024-07-01T12:00:00Z" });
  loadLog = logFor((q) => (q.get("twilioSid") === "SMw1" ? [loadedOnly, old] : [loadedOnly]));
  window.history.replaceState({}, "", "/?thread=cust-w&message=SMw1");
  setup(); await tick();
  expect(logRequests().some(([url]) => String(url).includes("customerId=cust-w") && String(url).includes("twilioSid=SMw1"))).toBe(true);
  expect(scrolled).toEqual(["sms-message-w-old"]);
  expect(screen.getAllByText("Newest loaded text").length).toBeGreaterThan(0); // still there
});

it("opens the thread that holds the alerted message when the customer texts from two numbers, with no extra fetch", async () => {
  const scrolled = [];
  Element.prototype.scrollIntoView = vi.fn(function scroll() { scrolled.push(this.id); });
  const a = inboundFrom("v-a", "From the cell", "+19415550188", { customerId: "cust-v", customerName: "V Person", twilioSid: "SMv-a", createdAt: "2024-07-01T12:10:00Z" });
  const b = inboundFrom("v-b", "From the landline", "+19415550199", { customerId: "cust-v", customerName: "V Person", twilioSid: "SMv-b", createdAt: "2024-07-01T12:00:00Z" });
  loadLog = logFor(() => [a, b]);
  window.history.replaceState({}, "", "/?thread=cust-v&message=SMv-b");
  setup(); await tick();
  expect(scrolled).toEqual(["sms-message-v-b"]);
  expect(logRequests().some(([url]) => String(url).includes("twilioSid="))).toBe(false);
});

// Owner 2026-11-19 ("Mark Texts Read" A): read a text from the list without opening it.
const readPosts = (path) => fetch.mock.calls.filter(([url, init]) => String(url).endsWith(path) && init?.method === "POST");

it("Mark read on a row clears the dot at once, writes 5 s later, and Undo takes it back", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false, conversationId: "conv-a" }];
  setup(); await tick();
  expect(screen.getByLabelText("Unread")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  expect(screen.queryByLabelText("Unread")).not.toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("Marked read");
  expect(screen.queryByText("Back")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(screen.getByLabelText("Unread")).toBeInTheDocument();
  await tick(6000);
  expect(readPosts("/messages/read-all")).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  await tick(4900);
  expect(readPosts("/messages/read-all")).toHaveLength(0);
  await tick(200);
  const [[, init]] = readPosts("/messages/read-all");
  // A timer-sent read outlives a tab that closes while it is in flight.
  expect(init.keepalive).toBe(true);
  // The row is one sender: its phone and newest text, so its older texts on pages not loaded are read too.
  expect(JSON.parse(init.body)).toEqual({ readBefore: "2024-07-01T12:00:00Z", contactPhone: "+19415550100" });
  expect(screen.queryByLabelText("Unread")).not.toBeInTheDocument();
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("a second Mark read sends the first one at once", async () => {
  messages = [
    { ...inbound("a", "Please check the gate"), isRead: false },
    { ...inbound("b", "Another request", "+19415550101"), isRead: false },
  ];
  setup(); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550101 read" }));
  await tick(0);
  expect(readPosts("/messages/read-all").map(([, init]) => JSON.parse(init.body).contactPhone)).toEqual(["+19415550100"]);
  await tick(5000);
  expect(readPosts("/messages/read-all").map(([, init]) => JSON.parse(init.body).contactPhone)).toEqual(["+19415550100", "+19415550101"]);
});

it("Mark all read reads every text up to the newest loaded one, and only shows while the whole list is loaded", async () => {
  messages = [
    { ...inbound("a", "Please check the gate"), isRead: false },
    { ...inbound("b", "Another request", "+19415550101"), isRead: false, createdAt: "2024-07-02T09:30:00Z" },
  ];
  setup(); await tick(); await pile("unread");
  fireEvent.change(searchBox(), { target: { value: "gate" } });
  expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();
  fireEvent.change(searchBox(), { target: { value: "" } });
  await tick();

  fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
  expect(screen.queryAllByLabelText("Unread")).toHaveLength(0);
  expect(screen.getByRole("status")).toHaveTextContent("Marked all texts read");
  await tick(5000);
  const [[, init]] = readPosts("/messages/read-all");
  expect(JSON.parse(init.body)).toEqual({ readBefore: "2024-07-02T09:30:00Z" });
  expect(readPosts("/messages/read")).toHaveLength(0);
});

it("the Log reuses the loaded list, and tapping the open pile does not reload it", async () => {
  messages = [inbound("a", "Please check the gate")];
  setup(); await tick();
  const loads = logRequests().length;
  await pile("log"); await pile("all"); await pile("all");
  expect(logRequests()).toHaveLength(loads);
  await pile("unread");
  const unreadLoads = logRequests().length;
  expect(unreadLoads).toBeGreaterThan(loads);
  await pile("log");
  expect(screen.getByText("Please check the gate")).toBeInTheDocument();
  expect(markAll()).toBeNull();
  await pile("unread"); await pile("unread");
  expect(logRequests()).toHaveLength(unreadLoads);
});

it("the Log filters texts by exact direction and type", async () => {
  messages = [
    inbound("a", "Thanks for the reminder"),
    { ...inbound("b", "Your visit is tomorrow", "+19415550101"), from: line, to: "+19415550101", direction: "outbound", messageType: "reminder" },
  ];
  setup(); await tick(); await pile("log");
  const choose = (name, value) => fireEvent.change(screen.getByRole("combobox", { name }), { target: { value } });
  choose("Type", "reminder");
  expect(screen.getByText("Your visit is tomorrow")).toBeInTheDocument();
  expect(screen.queryByText("Thanks for the reminder")).not.toBeInTheDocument();
  choose("Type", "all"); choose("Direction", "inbound");
  expect(screen.getByText("Thanks for the reminder")).toBeInTheDocument();
  expect(screen.queryByText("Your visit is tomorrow")).not.toBeInTheDocument();
});

it("phones get no Log tab, and a window that narrows while the Log is open goes back to All", async () => {
  const width = window.innerWidth;
  messages = [inbound("a", "Please check the gate")];
  setup(); await tick(); await pile("log");
  try {
    window.innerWidth = 390;
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    await tick();
    expect(screen.queryByRole("tab", { name: "Log" })).not.toBeInTheDocument();
    expect(pileTab("all")).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("combobox", { name: "Direction" })).not.toBeInTheDocument();
  } finally {
    window.innerWidth = width;
  }
});

it("an open conversation keeps the search, so a search that still filters new replies stays in view", async () => {
  messages = [inbound("a", "Please check the gate")];
  setup(); await tick();
  fireEvent.change(searchBox(), { target: { value: "gate" } }); await tick(1000);
  fireEvent.click(screen.getByText("Please check the gate")); await tick();
  expect(chatIsOpen()).toBe(true);
  expect(searchBox()).toHaveValue("gate");
  const loads = logRequests().length;
  await tick(30000);
  expect(logRequests().length).toBeGreaterThan(loads);
  expect(new URL(String(logRequests().at(-1)[0]), "http://x").searchParams.get("search")).toBe("gate");
});

it("a failed list read says so and the text stays unread", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false }];
  const okFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, init) => (String(url).endsWith("/messages/read-all") && init?.method === "POST"
    ? response({ error: "Unavailable" }, 503)
    : okFetch(url, init)));
  setup(); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  await tick(5000); await tick();
  expect(screen.getByRole("alert")).toHaveTextContent("The texts were not marked read");
  expect(screen.getByLabelText("Unread")).toBeInTheDocument();
});

it("leaving the inbox inside the 5 s sends the read instead of dropping it", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false }];
  const view = setup(); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  view.unmount(); await tick(0);
  expect(readPosts("/messages/read-all")).toHaveLength(1);
});

it("Undo ends when the write starts, and the dot stays hidden while the write is out", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false }];
  let answer;
  const okFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, init) => (String(url).endsWith("/messages/read-all") && init?.method === "POST"
    ? new Promise((resolve) => { answer = () => resolve(response({ success: true })); })
    : okFetch(url, init)));
  setup(); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  await tick(5000);
  expect(readPosts("/messages/read-all")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Unread")).not.toBeInTheDocument();
  await act(async () => { answer(); });
  await tick(0);
  expect(screen.queryByLabelText("Unread")).not.toBeInTheDocument();
});

it("Mark all read leaves a recruiting reply's dot, as the server leaves it unread", async () => {
  messages = [
    { ...inbound("a", "Please check the gate"), isRead: false },
    { ...inbound("j", "I can interview Tuesday", "+19415550109"), isRead: false, messageType: "job_applicant_reply" },
  ];
  setup(); await tick(); await pile("unread");
  fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
  expect(screen.getAllByLabelText("Unread")).toHaveLength(1);
  await tick(5000);
  expect(screen.getAllByLabelText("Unread")).toHaveLength(1);
});

it("Mark all read stays in the Unread pile when the loaded rows are all read (older unread texts may not be loaded)", async () => {
  setup(); await tick(); await pile("unread");
  expect(screen.queryByLabelText("Unread")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Mark all read" })).toBeInTheDocument();
});

it("Mark all read waits for the whole list to load after a search is cleared, so its cutoff never comes from search results", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false }];
  setup(); await tick(); await pile("unread");
  fireEvent.change(searchBox(), { target: { value: "gate" } });
  await tick();
  let release;
  const okFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, init) => (String(url).includes("/communications/log?") && !String(url).includes("search=")
    ? new Promise((resolve) => { release = () => resolve(okFetch(url, init)); })
    : okFetch(url, init)));
  fireEvent.change(searchBox(), { target: { value: "" } });
  await tick();
  expect(release).toBeDefined();
  expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();
  await act(async () => { release(); });
  await tick(0);
  expect(screen.getByRole("button", { name: "Mark all read" })).toBeInTheDocument();
});

it("closing or reloading the tab inside the Undo window sends the waiting read with keepalive", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false }];
  setup(); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  expect(readPosts("/messages/read-all")).toHaveLength(0);
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  const posts = readPosts("/messages/read-all");
  expect(posts).toHaveLength(1);
  expect(posts[0][1]).toMatchObject({ method: "POST", keepalive: true });
  expect(JSON.parse(posts[0][1].body)).toEqual({ readBefore: "2024-07-01T12:00:00Z", contactPhone: "+19415550100" });
  await tick(5000);
  expect(readPosts("/messages/read-all")).toHaveLength(1);
});

it("a row's Mark read leaves another sender's dot, and Undo brings the row's dot back", async () => {
  messages = [
    { ...inbound("a", "Please check the gate"), isRead: false },
    { ...inbound("a2", "Also the side door", "+19415550100"), isRead: false, createdAt: "2024-06-30T12:00:00Z" },
    { ...inbound("b", "Another request", "+19415550101"), isRead: false },
  ];
  setup(); await tick();
  expect(screen.getAllByLabelText("Unread")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  expect(screen.getAllByLabelText("Unread")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Mark +19415550101 read" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(screen.getAllByLabelText("Unread")).toHaveLength(2);
});

it("a background refresh that started before the read was confirmed does not bring the dot back", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false }];
  setup(); await tick();
  await tick(25000);
  let release;
  const okFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, init) => (String(url).includes("/communications/log?")
    ? new Promise((resolve) => { release = () => resolve(okFetch(url, init)); })
    : okFetch(url, init)));
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  await tick(4800);
  expect(release).toBeDefined();
  await tick(400);
  expect(readPosts("/messages/read-all")).toHaveLength(1);
  await act(async () => { release(); });
  await tick(0);
  expect(screen.queryByLabelText("Unread")).not.toBeInTheDocument();
});

it("a technician gets no Mark all read; its row Mark read sends the row's texts through the scoped id read", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false }];
  render(<MemoryRouter><Routes><Route element={<Outlet context={{ user: { id: "tech-1", role: "technician" } }} />}><Route path="*" element={<SmsTab active />} /></Route></Routes></MemoryRouter>);
  await tick(); await pile("unread");
  expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  await tick(5000);
  expect(readPosts("/messages/read-all")).toHaveLength(0);
  const [[, init]] = readPosts("/messages/read");
  expect(JSON.parse(init.body)).toEqual({ messageIds: ["a"] });
});

it("a second Mark all read tap during the Undo window is ignored, so Undo still takes the first back", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false }];
  setup(); await tick(); await pile("unread");
  fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
  expect(screen.getByRole("button", { name: "Mark all read" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
  await tick(0);
  expect(readPosts("/messages/read-all")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  await tick(6000);
  expect(readPosts("/messages/read-all")).toHaveLength(0);
  expect(screen.getByLabelText("Unread")).toBeInTheDocument();
});

it("Mark all read stays disabled while its write is out, so a slow write cannot be tapped twice", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false }];
  let answer;
  const okFetch = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, init) => (String(url).endsWith("/messages/read-all") && init?.method === "POST"
    ? new Promise((resolve) => { answer = () => resolve(response({ success: true })); })
    : okFetch(url, init)));
  setup(); await tick(); await pile("unread");
  fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
  await tick(5000);
  expect(readPosts("/messages/read-all")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Mark all read" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
  expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  await act(async () => { answer(); });
  await tick(0);
  expect(screen.getByRole("button", { name: "Mark all read" })).not.toBeDisabled();
});

it("a technician's large row read goes out in batches of 200 ids, all started at once", async () => {
  messages = Array.from({ length: 450 }, (_, i) => ({ ...inbound(`m${i}`, `Text ${i}`), isRead: false, createdAt: new Date(Date.UTC(2024, 6, 1, 12, 0, i)).toISOString() }));
  render(<MemoryRouter><Routes><Route element={<Outlet context={{ user: { id: "tech-1", role: "technician" } }} />}><Route path="*" element={<SmsTab active />} /></Route></Routes></MemoryRouter>);
  await tick();
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  // Closing the tab starts every batch at once, so none waits on another.
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  expect(readPosts("/messages/read").map(([, init]) => JSON.parse(init.body).messageIds.length)).toEqual([200, 200, 50]);
});

it("a very large technician row read keeps its keepalive bodies under the browser's shared 64 KiB", async () => {
  // Real ids are UUIDs: 200 of them are about 7.8 KiB of JSON.
  messages = Array.from({ length: 2000 }, (_, i) => ({ ...inbound(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, `Text ${i}`), isRead: false, createdAt: new Date(Date.UTC(2024, 6, 1, 12, 0, 0, i)).toISOString() }));
  render(<MemoryRouter><Routes><Route element={<Outlet context={{ user: { id: "tech-1", role: "technician" } }} />}><Route path="*" element={<SmsTab active />} /></Route></Routes></MemoryRouter>);
  await tick();
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  const posts = readPosts("/messages/read");
  // Every id is sent; the keepalive ones together stay under the shared budget.
  expect(posts.reduce((n, [, init]) => n + JSON.parse(init.body).messageIds.length, 0)).toBe(2000);
  const keepaliveBytes = posts.filter(([, init]) => init.keepalive).reduce((n, [, init]) => n + init.body.length, 0);
  expect(keepaliveBytes).toBeLessThanOrEqual(64 * 1024);
  expect(posts.some(([, init]) => !init.keepalive)).toBe(true);
});

it("a row read with one failed batch waits for every batch, then says the rest failed", async () => {
  messages = Array.from({ length: 450 }, (_, i) => ({ ...inbound(`m${i}`, `Text ${i}`), isRead: false, createdAt: new Date(Date.UTC(2024, 6, 1, 12, 0, i)).toISOString() }));
  const okFetch = fetch.getMockImplementation();
  let readCalls = 0;
  let answerLast;
  fetch.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/messages/read") && init?.method === "POST") {
      readCalls += 1;
      if (readCalls === 2) return response({ error: "boom" }, 500);
      if (readCalls === 3) return new Promise((resolve) => { answerLast = () => resolve(response({ success: true })); });
    }
    return okFetch(url, init);
  });
  render(<MemoryRouter><Routes><Route element={<Outlet context={{ user: { id: "tech-1", role: "technician" } }} />}><Route path="*" element={<SmsTab active />} /></Route></Routes></MemoryRouter>);
  await tick();
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  await tick(5000); await tick(0); await tick(0);
  expect(readPosts("/messages/read")).toHaveLength(3);
  const logCallsAfterReads = () => {
    const firstRead = fetch.mock.calls.findIndex(([u, init]) => String(u).endsWith("/messages/read") && init?.method === "POST");
    return fetch.mock.calls.slice(firstRead).filter(([u]) => String(u).includes("/communications/log")).length;
  };
  // Batch 2 failed, batch 3 is still out: no error and no refresh yet.
  expect(logCallsAfterReads()).toBe(0);
  expect(screen.queryByText("The texts were not marked read. Try again.")).not.toBeInTheDocument();
  await act(async () => { answerLast(); });
  await tick(0); await tick(0);
  expect(screen.getByText("The texts were not marked read. Try again.")).toBeInTheDocument();
  expect(logCallsAfterReads()).toBeGreaterThan(0);
});

it("opening a row inside its Undo window sends the waiting read and ends Undo", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false }];
  setup(); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
  expect(readPosts("/messages/read-all")).toHaveLength(0);
  fireEvent.click(screen.getByText("Please check the gate"));
  await tick(0);
  // Opening read the text, so Undo could no longer bring it back: it is gone, and the waiting read went out.
  expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  expect(readPosts("/messages/read-all")).toHaveLength(1);
});

it("opening another row leaves the first row's Undo in place", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false }, { ...inbound("b", "Second sender question", "+19415550111"), isRead: false }];
  setup(); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Mark +19415550100 read" }));
  fireEvent.click(screen.getByText("Second sender question"));
  await tick(0);
  expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
  expect(readPosts("/messages/read-all")).toHaveLength(0);
});

const recordContext = {
  nextVisit: { id: "visit-1", scheduledDate: "2099-12-19", serviceType: "Pest" },
  openQuote: { id: "quote-1", status: "sent" },
};
function withRecordReads(read) {
  const previous = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => {
    if (url.includes("/communications/agent-draft?")) return response({ threadContext: recordContext });
    if (url.includes("/dispatch/jobs/") || url.includes("/estimates?")) return read(url, options);
    if (url.includes("/schedule/list?ids=visit-1")) return response({ services: [{ id: "visit-1", told: { level: "hour", date: "2099-12-19", window: "12:00 PM - 2:00 PM" } }] });
    return previous(url, options);
  });
}

it("keeps a reply in place across both read-only details and closes on a recipient change", async () => {
  messages = [
    { ...inbound("a", "First home"), customerId: "acct-2", customerName: "Test Account" },
    { ...inbound("b", "Other home", "+19415550101"), customerId: "acct-3", customerName: "Other Account" },
  ];
  const read = vi.fn((url) => url.includes("/dispatch/jobs/")
    ? response({ id: "visit-1", customer_id: "acct-2", status: "confirmed", scheduled_date: "2099-12-19", window_start: "13:00:00", tech_full_name: "Sample Tech" })
    : response({ estimates: [{ id: "quote-1", customerId: "acct-2", status: "viewed", serviceInterest: "Sample service", token: "secret" }] }));
  withRecordReads(read);
  const { container } = setupWithOwner("records-owner");
  await tick();
  fireEvent.click(screen.getByText("First home"));
  await tick(650);
  const input = container.querySelector('textarea[name="smsMessage"]');
  fireEvent.change(input, { target: { value: "Keep this reply" } });
  await tick(650); // Let the existing greeting check finish before measuring detail reads.
  expect(read).not.toHaveBeenCalled();
  const start = fetch.mock.calls.length;
  const visit = screen.getByRole("button", { name: /Next visit/ });
  fireEvent.click(visit);
  await tick();
  expect(screen.getByText("Sample Tech")).toBeVisible();
  expect(screen.getByText(/1:00.* · Told: 12:00 PM - 2:00 PM/)).toBeVisible();
  const otherDay = screen.getByLabelText("Check another day");
  const beforeDate = fetch.mock.calls.length;
  fireEvent.change(otherDay, { target: { value: "2099-03-08" } });
  const dateLink = screen.getByRole("link", { name: /Open .*Mar 8 in Schedule/ });
  expect(dateLink).toHaveAttribute("href", "/admin/dispatch?tab=schedule&date=2099-03-08");
  expect(dateLink).toHaveAttribute("target", "_blank");
  expect(dateLink).toHaveAttribute("rel", "noopener noreferrer");
  fireEvent.change(otherDay, { target: { value: "" } });
  expect(dateLink).not.toBeInTheDocument();
  expect(fetch.mock.calls).toHaveLength(beforeDate);
  expect(screen.getByRole("link", { name: /Open in Schedule/ })).toHaveAttribute("href", "/admin/dispatch?tab=schedule&date=2099-12-19&appointment=visit-1");
  fireEvent.click(screen.getByRole("button", { name: "Back to Messages" }));
  expect(visit).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: /Quote Sent/i }));
  await tick();
  expect(screen.getByText("Sample service")).toBeVisible();
  expect(screen.queryByLabelText("Check another day")).toBeNull();
  const link = screen.getByRole("link", { name: /Open in Quotes/ });
  expect(link).toHaveAttribute("href", "/admin/pipeline?tab=estimates&selectedQuote=quote-1");
  expect(link).toHaveAttribute("target", "_blank");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(container.querySelector('textarea[name="smsMessage"]')).toBe(input);
  expect(input).toHaveValue("Keep this reply");
  expect(fetch.mock.calls.slice(start).every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
  expect(mockNavigate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  back();
  await tick();
  let finish;
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: /Next visit/ }));
  const signal = read.mock.calls.at(-1)[1].signal;
  fireEvent.click(screen.getByText("Other home"));
  await tick();
  expect(signal.aborted).toBe(true);
  finish(response({ id: "visit-1", customer_id: "acct-2", status: "confirmed", scheduled_date: "2099-12-19", tech_full_name: "Late result" }));
  await tick();
  expect(screen.queryByText("Late result")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it.each([
  ["different customer", /Next visit/, { id: "visit-1", customer_id: "acct-9", scheduled_date: "2099-12-19", status: "confirmed" }],
  ["moved", /Next visit/, { id: "visit-1", customer_id: "acct-2", scheduled_date: "2099-12-22", status: "confirmed" }],
  ["cancelled", /Next visit/, { id: "visit-1", customer_id: "acct-2", scheduled_date: "2099-12-19", status: "cancelled" }],
  ["closed quote", /Quote Sent/i, { estimates: [{ id: "quote-1", customerId: "acct-2", status: "accepted" }] }],
  ["wrong quote", /Quote Sent/i, { estimates: [{ id: "quote-2", customerId: "acct-2", status: "sent" }] }],
  ["other account", /Quote Sent/i, { estimates: [{ id: "quote-1", customerId: "acct-3", status: "sent" }] }],
])("withholds the full link for a changed record (%s)", async (_, name, data) => {
  messages = [{ ...inbound("a", "First home"), customerId: "acct-2", customerName: "Test Account" }];
  const read = vi.fn(() => response(data)).mockResolvedValueOnce(response({}, 503));
  withRecordReads(read);
  setupWithOwner("records-owner");
  await tick();
  fireEvent.click(screen.getByText("First home"));
  await tick(650);
  fireEvent.click(screen.getByRole("button", { name }));
  await tick();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await tick();
  const modal = within(screen.getByRole("dialog"));
  expect(modal.getByRole("alert")).toHaveTextContent("no longer available");
  expect(modal.queryByLabelText("Check another day")).toBeNull();
  expect(modal.queryByRole("link")).toBeNull();
});

it.each([
  ["linked customer", { customerId: "acct-2" }, "admin", true],
  ["unknown message", {}, "admin", false],
  ["shared phone", { customerId: "acct-1" }, "admin", false],
  ["conflicting link", { customerId: "acct-2", linkedCustomerId: "acct-1" }, "admin", false],
  ["technician", { customerId: "acct-2" }, "technician", false],
])("offers a booking handoff only from a consistent office thread (%s)", async (_, identity, role, visible) => {
  withRecordReads(vi.fn());
  messages = [
    { ...inbound("new", "Can I book?"), customerId: "acct-2", customerName: "Test Account" },
    { ...inbound("old", "Earlier text"), ...identity, createdAt: "2024-06-30T12:00:00Z" },
  ];
  render(<MemoryRouter><Routes><Route element={<Outlet context={{ user: { role, id: "fixture" } }} />}>
    <Route path="*" element={<SmsTab active />} />
  </Route></Routes></MemoryRouter>);
  await tick();
  fireEvent.click(screen.getByText("Can I book?"));
  await tick(650);
  expect(Boolean(screen.queryByRole("button", { name: /Next visit/ }))).toBe(visible);
  expect(Boolean(screen.queryByRole("button", { name: /Quote Sent/i }))).toBe(visible);
  const link = screen.queryByRole("link", { name: /Book visit/ });
  if (!visible) return expect(link).toBeNull();
  expect(link).toHaveAttribute("href", "/admin/dispatch?tab=schedule&customer=acct-2&chooseTime=1");
  expect(link).toHaveAttribute("target", "_blank");
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
});

it.each([
  ["one account", {}, true],
  ["conflicting link", { linkedCustomerId: "acct-3" }, false],
  ["conflicting household", { householdContact: { customerId: "acct-4" } }, false],
  ["unknown number", { customerId: null }, false],
])("books from the mobile unanswered list without opening or marking the thread (%s)", async (_, identity, visible) => {
  messages = [{ ...inbound("new", "Can I book?"), isRead: false, responseNeedsResponse: true,
    customerId: "acct-2", customerName: "Sample Contact", ...identity }];
  render(<MemoryRouter><Routes><Route element={<Outlet context={{ phoneLists: true, user: { role: "admin", id: "fixture" } }} />}>
    <Route path="*" element={<SmsTab active />} />
  </Route></Routes></MemoryRouter>);
  await tick();
  expect(screen.queryByRole("link", { name: /Book visit/ })).toBeNull();
  fireEvent.click(pileTab("unanswered"));
  expect(screen.queryByRole("link", { name: /Book visit/ })).toBeNull();
  await tick();
  expect(screen.getByText("Can I book?")).toBeInTheDocument();
  const link = screen.queryByRole("link", { name: /Book visit/ });
  if (!visible) return expect(link).toBeNull();
  expect(link).toHaveAttribute("href", "/admin/dispatch?tab=schedule&customer=acct-2&chooseTime=1");
  expect(link).toHaveAttribute("target", "_blank");
  link.addEventListener("click", (event) => event.preventDefault());
  fireEvent.click(link);
  await tick();
  expect(pileTab("unanswered")).toHaveAttribute("aria-selected", "true");
  expect(readPosts("/messages/read")).toHaveLength(0);
});

// The last lists are kept for a signed-in phone only.
function phoneSignIn() {
  vi.stubGlobal("innerWidth", 390);
  localStorage.setItem("waves_admin_token", "sample");
}

it("restores a filtered mobile search with fresh pages and no previous recipient", async () => {
  phoneSignIn();
  const showInbox = (returnTab) => render(<MemoryRouter><Routes><Route element={
    <Outlet context={{ phoneLists: true, returnTab, user: { role: "admin", id: "fixture" } }} />
  }><Route path="*" element={<main id="admin-main"><SmsTab active /></main>} /></Route></Routes></MemoryRouter>);
  let label = "Original";
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    return response({ page, hasMore: page === 1, messages: [
      { ...inbound(String(page), label + " gate " + page, "+1941555010" + page), responseNeedsResponse: true },
    ] });
  };
  const list = showInbox(null);
  await tick();
  fireEvent.click(pileTab("unanswered"));
  fireEvent.change(searchBox(), { target: { value: "gate" } });
  await tick();
  fireEvent.click(screen.getByRole("button", { name: /Load older conversations/ }));
  await tick();
  fireEvent.click(screen.getByText("Original gate 2"));
  switchPhoneTab(false);
  list.unmount();
  label = "Updated";
  fetch.mockClear();
  showInbox("communications");
  // The last list is readable at once, and locked until the server answers.
  const old = screen.getByText("Original gate 2");
  expect(old.closest("fieldset")).toBeDisabled();
  fireEvent.click(old);
  expect(screen.getByText("Original gate 2")).toBe(old);
  expect(readPosts("/messages/read")).toHaveLength(0);
  await tick(0);
  expect(screen.getByText("Updated gate 2").closest("fieldset")).toBeEnabled();
  expect(pileTab("unanswered")).toHaveAttribute("aria-selected", "true");
  expect(searchBox()).toHaveValue("gate");
  expect(screen.getByText("Updated gate 2")).toBeInTheDocument();
  expect(logRequests()).toHaveLength(2);
  for (const [url] of logRequests()) {
    expect(url).toContain("needsResponse=true");
    expect(url).toContain("search=gate");
  }
  expect(screen.queryByText("Original gate 2")).toBeNull();
  expect(screen.queryByRole("link", { name: /Book visit/ })).toBeNull();
  forgetPhoneLists();
});

it("keeps the last texts locked when the fresh ones fail, and never starts a link from them", async () => {
  phoneSignIn();
  const show = (at) => render(<MemoryRouter initialEntries={[at]}><Routes><Route element={
    <Outlet context={{ phoneLists: true, user: { role: "admin", id: "fixture" } }} />
  }><Route path="*" element={<SmsTab active />} /></Route></Routes></MemoryRouter>);
  loadLog = () => response({ page: 1, hasMore: false, messages: [{ ...inbound("1", "Kept text"), responseNeedsResponse: true }] });
  const first = show("/admin/communications");
  await tick();
  expect(screen.getByText("Kept text").closest("fieldset")).toBeEnabled();
  first.unmount();
  loadLog = () => response({ error: "Sample failure" }, 500);
  const second = show("/admin/communications");
  await tick();
  const text = screen.getByText("Kept text");
  expect(text.closest("fieldset")).toBeDisabled();
  fireEvent.click(text);
  expect(readPosts("/messages/read")).toHaveLength(0);
  second.unmount();
  show("/admin/communications?thread=%2B19415550100");
  expect(screen.queryByText("Kept text")).toBeNull();
  forgetPhoneLists();
});

async function openLongPhoneThread({ unread = false, alert = false } = {}) {
  messages = Array.from({ length: 58 }, (_, i) => ({
    ...inbound(`old-${i}`, `History item ${i}`), twilioSid: `SM-${i}`,
    isRead: !(unread && i === 1), createdAt: new Date(Date.UTC(2026, 11, 1, 1, i)).toISOString(),
  })).reverse();
  if (alert) window.history.replaceState({}, "", "/?thread=%2B19415550100&message=SM-1");
  render(<MemoryRouter><Routes><Route element={<Outlet context={{ user: { id: "office", role: "admin" }, phoneLists: true }} />}>
    <Route path="*" element={<SmsTab active />} />
  </Route></Routes></MemoryRouter>);
  await tick();
  if (!alert) fireEvent.click(screen.getByText("History item 57"));
  await tick();
}

it("opens a long phone conversation at its recent messages and reveals older batches without refetching", async () => {
  await openLongPhoneThread();
  expect(Element.prototype.scrollIntoView.mock.instances.at(-1)?.id).toBe("sms-message-old-57");
  const calls = logRequests().length;
  expect(screen.getByText("History item 34")).toBeVisible();
  expect(screen.queryByText("History item 33")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Show 24 earlier messages/ }));
  expect(screen.getByText("History item 10")).toBeVisible();
  expect(screen.queryByText("History item 9")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Show 10 earlier messages/ }));
  expect(screen.getByText("History item 0")).toBeVisible();
  expect(logRequests()).toHaveLength(calls);
});

it.each(["unread", "alert"])("keeps the older %s visible in a long phone conversation", async (kind) => {
  await openLongPhoneThread({ [kind]: true });
  expect(Element.prototype.scrollIntoView.mock.instances.at(-1)?.id).toBe("sms-message-old-1");
  expect(screen.getByText("History item 1")).toBeVisible();
  await tick(4000);
  expect(screen.getByText("History item 1")).toBeVisible();
});

function phoneInbox(path = "/admin/communications") {
  render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route element={<Outlet context={{ user: { id: "fixture", role: "admin" }, phoneLists: true }} />}>
      <Route path="*" element={<SmsTab active />} />
    </Route>
  </Routes></MemoryRouter>);
}

const phoneButton = (name) => screen.getByRole("button", { name });

function replyRow(id, createdAt = "2026-12-18T13:50:00Z") {
  return { ...inbound(id, `Question ${id}`, `+1941555010${id}`), createdAt,
    conversationId: `conv-${id}`, customerName: `Office ${id}`, responseNeedsResponse: true };
}

it.each(["search", "filter"])("restarts a new phone reply %s if a prior Done finishes during its load", async (change) => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  messages = [replyRow(1)];
  let finishDone, finishStale;
  const normal = fetch.getMockImplementation();
  fetch.mockImplementation((url, opts) => String(url).endsWith("/conversations/triage")
    ? new Promise((resolve) => { finishDone = resolve; })
    : normal(url, opts));
  phoneInbox(change === "filter" ? "/admin/communications" : "/admin/communications?needsResponse=true#tab=sms");
  await tick();
  fireEvent.click(phoneButton("Mark Office 1 done")); await tick();
  loadLog = () => new Promise((resolve) => { finishStale = resolve; });
  if (change === "filter") fireEvent.click(pileTab("unanswered"));
  else fireEvent.change(searchBox(), { target: { value: "Office 2" } });
  await tick();
  loadLog = () => response({ messages: [replyRow(2)], page: 1 });
  await act(async () => finishDone(response({ inboxHandledAt: "2026-12-18T14:00:00Z" })));
  await tick();
  await act(async () => finishStale(response({ messages, page: 1 })));
  expect(screen.getByText("Question 2")).toBeVisible();
  expect(screen.queryByText("Question 1")).toBeNull();
  expect(logRequests()).toHaveLength(3);
  const params = new URL(logRequests().at(-1)[0], "http://localhost").searchParams;
  expect(params.get("excludeHandled")).toBe("true");
  expect(params.get("search")).toBe(change === "filter" ? null : "Office 2");
});

const replyLayout = (phoneLists) => <MemoryRouter initialEntries={["/admin/communications?needsResponse=true#tab=sms"]}><Routes>
    <Route element={<Outlet context={{ user: { id: "fixture", role: "admin" }, phoneLists }} />}>
      <Route path="*" element={<SmsTab active />} />
    </Route>
  </Routes></MemoryRouter>;

it.each([false, true])("rechecks the open chat when rotating into phone Needs reply, still pending %s", async (waiting) => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  loadLog = (url) => {
    const phone = url.searchParams.get("excludeHandled") === "true";
    if (phone && url.searchParams.has("phone")) return response({ messages: waiting ? [replyRow(1)] : [], page: 1 });
    return response({ messages: [replyRow(phone ? 2 : 1)], hasMore: true, page: 1 });
  };
  const view = render(replyLayout(false)); await tick();
  fireEvent.click(screen.getByText("Question 1")); await tick();
  const before = logRequests().length;
  view.rerender(replyLayout(true)); await tick();
  const reads = logRequests().slice(before).map(([url]) => new URL(url, "http://localhost").searchParams);
  expect(reads.map((params) => [params.get("excludeHandled"), params.has("phone")])).toEqual([["true", false], ["true", true]]);
  if (waiting) expect(phoneButton("Done")).toBeEnabled();
  else {
    expect(screen.queryAllByText("Question 1")).toHaveLength(0);
    expect(screen.getByText("Question 2")).toBeVisible();
  }
});

it("restarts filtered paging on rotation and ignores a late desktop page", async () => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  let finishPage;
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    const phone = url.searchParams.get("excludeHandled") === "true";
    if (!phone && page === 2) return new Promise((resolve) => { finishPage = resolve; });
    return response({ messages: [replyRow(phone ? page + 1 : 1)], hasMore: true, page });
  };
  const view = render(replyLayout(false)); await tick();
  fireEvent.click(phoneButton(/Load older conversations/)); await tick();
  view.rerender(replyLayout(true)); await tick();
  await act(async () => finishPage(response({ messages: [replyRow(9)], page: 2 })));
  expect(screen.getByText("Question 2")).toBeVisible();
  expect(screen.queryByText("Question 9")).toBeNull();
  fireEvent.click(phoneButton(/Load older conversations/)); await tick();
  expect(screen.getByText("Question 3")).toBeVisible();
  view.rerender(replyLayout(false)); await tick();
  expect(screen.getByText("Question 1")).toBeVisible();
  expect(screen.queryByText("Question 2")).toBeNull();
  expect(logRequests().map(([url]) => {
    const params = new URL(url, "http://localhost").searchParams;
    return [params.get("page"), params.has("excludeHandled")];
  })).toEqual([["1", false], ["2", false], ["1", true], ["2", true], ["1", false]]);
});

it("keeps a phone Load older request when Done lands before its next page", async () => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  let finishOldPage, shifted = false;
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    if (!shifted && page === 2) return new Promise((resolve) => { finishOldPage = resolve; });
    return response({ messages: [replyRow(shifted ? page + 1 : page)], hasMore: page === 1, page });
  };
  phoneInbox("/admin/communications?needsResponse=true#tab=sms"); await tick();
  fireEvent.click(phoneButton(/Load older conversations/)); await tick();
  shifted = true;
  fireEvent.click(phoneButton("Mark Office 1 done")); await tick();
  await act(async () => finishOldPage(response({ messages: [replyRow(2)], page: 2 })));
  expect(screen.getByText("Question 2")).toBeVisible();
  expect(screen.getByText("Question 3")).toBeVisible();
  expect(screen.queryByText("Question 1")).toBeNull();
  expect(screen.queryByRole("button", { name: /Load older conversations/ })).toBeNull();
});

it.each(["filter", "search"])("waits for the phone reply %s before offering Done on older chats", async (change) => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  const older = replyRow(1, "2026-10-12T13:00:00Z");
  messages = [change === "filter" ? { ...older, responseNeedsResponse: undefined } : older];
  phoneInbox(change === "filter" ? "/admin/communications" : "/admin/communications?needsResponse=true#tab=sms");
  await tick();
  const done = () => screen.queryByRole("button", { name: "Mark Office 1 done" });
  expect(Boolean(done())).toBe(change === "search");
  let finish;
  loadLog = () => new Promise((resolve) => { finish = resolve; });
  if (change === "filter") fireEvent.click(pileTab("unanswered"));
  else fireEvent.change(searchBox(), { target: { value: "Office" } });
  await tick();
  expect(screen.getByText("Question 1")).toBeVisible();
  expect(done()).toBeNull();
  await act(async () => finish(response({ error: "Unavailable" }, 503)));
  await tick();
  expect(screen.getByRole("alert")).toHaveTextContent("Messages could not be refreshed");
  expect(done()).toBeNull();
  loadLog = () => response({ messages: [older], page: 1 });
  fireEvent.click(phoneButton("Retry")); await tick();
  expect(done()).toBeEnabled();
});

it("requires server confirmation for Done on an older chat added to phone Needs reply", async () => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  messages = [{ ...replyRow(1, "2026-10-12T13:00:00Z"), responseNeedsResponse: undefined }];
  phoneInbox("/admin/communications?needsResponse=true#tab=sms"); await tick();
  expect(screen.getByText("Question 1")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Mark Office 1 done" })).toBeNull();
});

it.each(["question", "photo"])("offers Done on a confirmed %s after a past spam verdict in phone Needs reply", async (kind) => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  const recent = replyRow(1);
  const older = { ...replyRow(1, "2026-10-12T13:00:00Z"), id: "old", body: "Old pitch",
    responseNeedsResponse: false, spamEnforced: true, isRead: true };
  messages = [kind === "photo" ? { ...recent, body: "", media: [{ url: "/fixture.jpg", contentType: "image/jpeg" }] } : recent, older];
  phoneInbox(); await tick();
  expect(screen.queryByRole("button", { name: "Mark Office 1 done" })).toBeNull();
  fireEvent.click(pileTab("unanswered")); await tick();
  expect(phoneButton("Mark Office 1 done")).toBeEnabled();
  fireEvent.click(screen.getByText("Office 1")); await tick();
  expect(phoneButton("Not spam")).toBeEnabled();
  expect(phoneButton("Done")).toBeEnabled();
});

it("offers Done for older chats in phone Needs reply from the list and reader, not All", async () => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  messages = [replyRow(1, "2026-10-12T13:00:00Z")];
  phoneInbox(); await tick();
  expect(screen.queryByRole("button", { name: "Mark Office 1 done" })).toBeNull();
  fireEvent.click(pileTab("unanswered")); await tick();
  expect(phoneButton("Mark Office 1 done")).toBeEnabled();
  fireEvent.click(screen.getByText("Question 1")); await tick();
  fireEvent.click(phoneButton("Done")); await tick();
  expect(phoneButton("Pin")).toBeVisible();
  const action = fetch.mock.calls.find(([url]) => String(url).endsWith("/conversations/triage"));
  expect(JSON.parse(action[1].body)).toMatchObject({ action: "done", conversationIds: ["conv-1"] });
});

it.each(["search", "history"])("rebuilds phone pages if %s moves a row without changing pending IDs", async (kind) => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  let shifted = false;
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    const index = shifted ? page : page + 1;
    // The matching set can change above an otherwise stable page boundary.
    const nextId = kind === "search" ? undefined : index + 1;
    return response({ messages: [replyRow(index)], page, hasMore: true, replyVersion: "same", replyNextId: nextId });
  };
  phoneInbox("/admin/communications?needsResponse=true#tab=sms"); await tick();
  if (kind === "search") {
    fireEvent.change(searchBox(), { target: { value: "Office" } });
    await tick();
  }
  shifted = true;
  fireEvent.click(phoneButton(/Load older conversations/)); await tick();
  expect(screen.getByText("Question 1")).toBeVisible();
  expect(screen.getByText("Question 2")).toBeVisible();
});

it.each([true, false])("confirms the open phone chat after replacing pages, still waiting %s", async (waiting) => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  let shifted = false;
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    const replyVersion = shifted ? "after" : "before";
    if (url.searchParams.has("phone")) return response({ messages: waiting ? [replyRow(1)] : [], page, replyVersion });
    return response({ messages: [replyRow(shifted ? page + 1 : page)], page, hasMore: true, replyVersion });
  };
  phoneInbox("/admin/communications?needsResponse=true#tab=sms"); await tick();
  fireEvent.click(screen.getByText("Question 1")); await tick();
  const before = logRequests().length;
  shifted = true;
  fireEvent.click(phoneButton(/Load older SMS history/)); await tick();
  expect(logRequests().slice(before).filter(([url]) => String(url).includes("phone="))).toHaveLength(1);
  if (waiting) expect(phoneButton("Done")).toBeEnabled();
  else {
    expect(screen.queryAllByText("Question 1")).toHaveLength(0);
    expect(screen.getByText("Question 2")).toBeVisible();
  }
});

it("reconciles earlier phone reply pages when another staff member finishes a chat", async () => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  let shifted = false;
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    return response({ messages: [replyRow(shifted ? page + 1 : page)], page, hasMore: true,
      replyVersion: shifted ? "after" : "before" });
  };
  phoneInbox("/admin/communications?needsResponse=true#tab=sms"); await tick();
  const more = async () => { fireEvent.click(phoneButton(/Load older conversations/)); await tick(); };
  await more();
  expect(logRequests()).toHaveLength(2);
  shifted = true;
  await more();
  expect(screen.queryByText("Question 1")).toBeNull();
  for (const id of [2, 3, 4]) expect(screen.getByText("Question " + id)).toBeVisible();
  expect(logRequests()).toHaveLength(5);
  await more();
  expect(logRequests()).toHaveLength(6);
  expect(screen.getByText("Question 5")).toBeVisible();
});

it("keeps the last good phone reply list when pages disagree during a refresh", async () => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  let changed = false;
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    const newer = changed && page === 2;
    return response({ messages: [replyRow(newer ? 3 : page)], page, hasMore: true,
      replyVersion: newer ? "after" : "before" });
  };
  phoneInbox("/admin/communications?needsResponse=true#tab=sms"); await tick();
  fireEvent.click(phoneButton(/Load older conversations/)); await tick();
  changed = true;
  await tick(30000);
  expect(screen.getByText("Question 2")).toBeVisible();
  expect(screen.queryByText("Question 3")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("Messages could not be refreshed");
});

it("rebuilds phone reply pages after Done so shifted conversations cannot be skipped", async () => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  let shifted = false;
  loadLog = (url) => {
    const page = Number(url.searchParams.get("page"));
    return response({ messages: [replyRow(shifted ? page + 1 : page)], page, hasMore: true });
  };
  phoneInbox("/admin/communications?needsResponse=true#tab=sms"); await tick();
  const more = async () => { fireEvent.click(phoneButton(/Load older conversations/)); await tick(); };
  await more();
  expect(logRequests()).toHaveLength(2);
  fireEvent.click(phoneButton("Mark Office 1 done")); await tick();
  expect(logRequests()).toHaveLength(2);
  shifted = true;
  await more();
  expect(screen.getByText("Question 3")).toBeVisible();
  expect(screen.getByText("Question 4")).toBeVisible();
  expect(screen.queryByText("Question 1")).toBeNull();
  const count = logRequests().length;
  await more();
  expect(logRequests()).toHaveLength(count + 1);
  expect(screen.getByText("Question 5")).toBeVisible();
});

it("ignores a phone reply refresh started before Done and accepts the next refresh", async () => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  messages = [replyRow(1)];
  phoneInbox("/admin/communications?needsResponse=true#tab=sms"); await tick();
  let resolvePoll;
  loadLog = () => new Promise((resolve) => { resolvePoll = resolve; });
  await tick(30000);
  fireEvent.click(phoneButton("Mark Office 1 done")); await tick();
  await act(async () => resolvePoll(response({ messages, page: 1 })));
  expect(screen.queryByText("Question 1")).toBeNull();
  loadLog = null;
  messages = [replyRow(2)];
  await tick(30000);
  expect(screen.getByText("Question 2")).toBeVisible();
});

it("removes Done from phone Needs reply immediately and reopens for a later question", async () => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  const row = { ...inbound("a", "Visit today?"), createdAt: "2026-12-18T13:50:00Z",
    conversationId: "conv-a", customerName: "Test office", responseNeedsResponse: true };
  messages = [row];
  phoneInbox("/admin/communications?needsResponse=true#tab=sms"); await tick();
  expect(logRequests().at(-1)[0]).toContain("excludeHandled=true");
  fireEvent.click(phoneButton("Mark Test office done")); await tick();
  expect(screen.queryByText("Visit today?")).toBeNull();
  expect(screen.getByText("No conversations found.")).toBeVisible();
  expect(logRequests()).toHaveLength(1);
  messages = [{ ...row, id: "b", body: "What about tomorrow?", createdAt: "2026-12-18T14:00:01Z",
    inboxHandledAt: "2026-12-18T14:00:00Z" }];
  await tick(30000);
  expect(screen.getByText("What about tomorrow?")).toBeVisible();
});

it("offers Mark all read only in the Unread pile, and never in a search or before the whole list is loaded", async () => {
  messages = [{ ...inbound("a", "Please check the gate"), isRead: false, responseNeedsResponse: true }];
  phoneInbox(); await tick();
  expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
  expect(searchBox()).toHaveAttribute("placeholder", "Search texts");
  expect(markAll()).toBeNull();
  await pile("unread");
  expect(markAll()).toBeEnabled();
  const search = searchBox();
  search.focus();
  fireEvent.change(search, { target: { value: "gate" } });
  expect(search).toHaveFocus();
  expect(markAll()).toBeNull();
  await tick();
  fireEvent.change(search, { target: { value: "" } });
  expect(markAll()).toBeNull();
  await tick();
  expect(markAll()).toBeEnabled();
  await pile("unanswered");
  expect(logRequests().at(-1)[0]).toContain("needsResponse=true");
  expect(markAll()).toBeNull();
  expect(readPosts("/messages/read-all")).toHaveLength(0);
  expect(readPosts("/messages/read")).toHaveLength(0);
});

it("keeps unread and waiting separate and lets staff undo a phone bulk read", async () => {
  vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
  const createdAt = "2026-12-18T13:30:00Z";
  messages = [
    { ...inbound("a", "Visit today?"), isRead: false, createdAt, responseNeedsResponse: true },
    { ...inbound("b", "Please call", "+19415550101"), createdAt, responseNeedsResponse: true },
    { ...inbound("c", "Thank you", "+19415550102"), createdAt, responseNeedsResponse: false },
  ];
  phoneInbox(); await tick();
  const follows = (a, b) => screen.getByText(a).compareDocumentPosition(screen.getByText(b)) & Node.DOCUMENT_POSITION_FOLLOWING;
  expect(screen.getByText("Needs reply (2)")).toBeVisible();
  expect(follows("Please call", "Earlier and handled") && follows("Earlier and handled", "Thank you")).toBeTruthy();
  expect(logRequests()).toHaveLength(1);
  await pile("unread");
  expect(screen.getByText(/Includes older texts/)).toBeInTheDocument();
  fireEvent.click(phoneButton("Mark all read"));
  expect(screen.queryByText("Visit today?")).toBeNull();
  await pile("all");
  expect(screen.getByText("Needs reply (2)")).toBeVisible();
  expect(screen.queryByLabelText("Unread")).toBeNull();
  fireEvent.click(phoneButton("Undo"));
  await tick(5500);
  expect(readPosts("/messages/read-all")).toHaveLength(0);
  expect(screen.getByLabelText("Unread")).toBeInTheDocument();
  await pile("unread");
  expect(screen.queryByText("Please call")).toBeNull();
  expect(screen.getByText("Visit today?")).toBeVisible();
});

it("shows an empty pile in one line and keeps the list when a refresh fails", async () => {
  phoneInbox(); await tick();
  await pile("spam");
  expect(screen.getByText("No conversations found.")).toBeVisible();
  await pile("unknown");
  expect(screen.getByText("Please check the gate")).toBeVisible();
  await pile("all");
  failLog = true;
  await tick(30000);
  expect(screen.getByRole("alert")).toHaveTextContent("Messages could not be refreshed");
  expect(screen.getByText("Please check the gate")).toBeVisible();
  failLog = false;
  fireEvent.click(phoneButton("Retry")); await tick();
  expect(screen.queryByRole("alert")).toBeNull();
});

const previewRow = { ...inbound("a", undefined), previewText: "Short preview", inboxPreview: true, isRead: false };

it("opens only a complete phone thread and acknowledges it after the detail response", async () => {
  let resolve;
  loadLog = (url) => {
    expect(url.searchParams.get("view")).toBe("inbox");
    return url.searchParams.get("expandId") === "a" ? new Promise((done) => { resolve = done; })
      : response({ inboxRows: [previewRow], page: 1 });
  };
  phoneInbox(); await tick();
  fireEvent.click(screen.getByText("Short preview"));
  await tick();
  expect(screen.getByText("Opening conversation…")).toBeVisible();
  const preview = screen.getByRole("region", { name: "Conversation preview" });
  expect(preview).toHaveTextContent("Short preview");
  expect(preview.querySelector("button, a, textarea, input")).toBeNull();
  expect(readPosts("/messages/read")).toHaveLength(0);
  expect(document.querySelector(".staff-conversation-header")).toBeNull();
  resolve(response({ inboxRows: [{ ...inbound("a", "Complete request"), isRead: false }], page: 1 }));
  await tick();
  expect(document.getElementById("sms-message-a")).toHaveTextContent("Complete request");
  expect(readPosts("/messages/read")).toHaveLength(1);
});

it.each([
  ["partial", [previewRow]],
  ["moved", [{ ...inbound("a", "Changed phone", "+19415550101"), isRead: false }]],
  ["missing", [{ ...inbound("other", "Wrong record"), isRead: false }]],
])("never opens or acknowledges a %s inbox result", async (_, inboxRows) => {
  loadLog = (url) => response({ inboxRows: url.searchParams.has("expandId") ? inboxRows : [previewRow], page: 1 });
  phoneInbox(); await tick();
  fireEvent.click(screen.getByText("Short preview")); await tick();
  expect(screen.getByText(/This conversation changed/)).toBeInTheDocument();
  expect(document.querySelector(".staff-conversation-header")).toBeNull();
  expect(readPosts("/messages/read")).toHaveLength(0);
});

it("ignores a delayed phone detail after Back and searches full history", async () => {
  let resolve;
  loadLog = (url) => {
    if (url.searchParams.has("expandId")) return new Promise((done) => { resolve = done; });
    if (url.searchParams.get("search")) return response({ messages: [inbound("b", "Older text")] });
    return response({ inboxRows: [previewRow], page: 1 });
  };
  phoneInbox(); await tick();
  fireEvent.click(screen.getByText("Short preview")); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  resolve(response({ inboxRows: [{ ...inbound("a", "Late text"), isRead: false }] }));
  await tick();
  expect(screen.getByText("Short preview")).toBeVisible();
  expect(readPosts("/messages/read")).toHaveLength(0);
  fireEvent.change(searchBox(), { target: { value: "Older" } });
  await tick();
  expect(logRequests().at(-1)[0]).not.toContain("view=inbox");
  expect(screen.getByText("Older text")).toBeVisible();
});

it("upgrades both pages from a phone preview when loading older conversations", async () => {
  loadLog = (url) => url.searchParams.has("view") ? response({ inboxRows: [previewRow], hasMore: true, page: 1 })
    : response({ messages: [url.searchParams.get("page") === "1" ? inbound("a", "Full first") : inbound("b", "Full second", "+19415550101")] });
  phoneInbox(); await tick();
  fireEvent.click(screen.getByRole("button", { name: /Load older conversations/ })); await tick();
  expect(screen.getByText("Full first")).toBeVisible();
  expect(screen.getByText("Full second")).toBeVisible();
  expect(screen.queryByText("Short preview")).toBeNull();
});

it("gives the phone thread customer name a 44px hit target and keeps profile taps separate from thread taps", async () => {
  messages = [{ ...inbound("a", "Short preview"), customerId: "acct-2", customerName: "Sample Contact" }];
  phoneInbox();
  await tick();

  const nameBtn = screen.getByRole("button", { name: "Sample Contact" });
  expect(nameBtn).toHaveAttribute("title", "Open customer profile");
  const style = document.createElement("style");
  style.textContent = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "staffInbox.css"), "utf8");
  document.head.appendChild(style);
  try {
    expect(getComputedStyle(nameBtn).minHeight).toBe("44px");
    expect(getComputedStyle(nameBtn).minWidth).toBe("44px");
  } finally {
    style.remove();
  }

  fireEvent.click(nameBtn);
  await tick();
  expect(document.querySelector(".staff-conversation-header")).toBeNull();
  expect(screen.getByText("Short preview")).toBeInTheDocument();

  fireEvent.click(screen.getByText("Short preview"));
  await tick();
  expect(document.querySelector(".staff-conversation-header")).toBeInTheDocument();
});
