// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SmsTab, isStaffComposerActive } from "./CommunicationsPageV2";
import { SMS_DRAFT_STORAGE_KEY } from "../../hooks/useSmsDraft";

const line = "+19413187612";
const inbound = (id, body, phone = "+19415550100", extra = {}) => ({
  id, from: phone, to: line, direction: "inbound", body, isRead: false,
  createdAt: "2024-07-01T12:00:00Z", ...extra,
});
const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const tick = async (ms = 350) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

let messages, blockedNumbers, sendHandler;

const setup = (route = "/", props = {}, ownerId = "admin-1") =>
  render(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route element={<Outlet context={{ user: { id: ownerId, role: "admin" } }} />}>
          <Route path="*" element={<SmsTab active {...props} />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

beforeEach(() => {
  vi.useFakeTimers();
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.setItem("waves_admin_token", "synthetic-token");
  sessionStorage.clear();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  messages = [
    inbound("m1", "Can we move Tuesday to afternoon?", "+19415550100", { customerName: "Alice Lane", customerId: "cust-1" }),
    inbound("m2", "Thanks for treating the yard", "+19415550101", { customerName: "Bob Marsh", customerId: "cust-2", isRead: true }),
  ];
  blockedNumbers = [];
  sendHandler = () => jsonResponse({ sent: true, providerMessageId: "SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    const parsed = new URL(String(url), "http://localhost");
    if (parsed.pathname.endsWith("/log")) return jsonResponse({ messages, hasMore: false, page: 1 });
    if (parsed.pathname.endsWith("/blocked-numbers")) return jsonResponse({ numbers: blockedNumbers });
    if (parsed.pathname.endsWith("/sms")) return sendHandler(init);
    if (parsed.pathname.endsWith("/drafts/approval-1")) {
      return jsonResponse({ id: "approval-1", draftResponse: "Pending draft reply", recipientPhone: "+19415550100", customerPhone: "+19415550100", resolvedFromNumber: line });
    }
    return jsonResponse({});
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

it("keeps the empty staff composer closed, with the form mounted, until New text opens it at the To box", async () => {
  const { container } = setup();
  await tick();

  expect(container.querySelector(".staff-inbox-sms")).toBeInTheDocument();
  const composer = container.querySelector("#sms-compose-v2");
  expect(composer).toHaveClass("staff-inbox-composer-collapsed");
  // Hidden fields and recipient lock guard stay mounted
  expect(screen.getByRole("textbox", { name: "Text message" })).toBeDisabled();
  expect(container.querySelector('input[type="file"]')).toBeDisabled();

  const toggle = screen.getByRole("button", { name: "New text" });
  expect(toggle).toHaveAttribute("aria-controls", "sms-compose-v2");
  expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();

  fireEvent.click(toggle);
  expect(toggle).toHaveTextContent("Close new text");
  expect(composer).not.toHaveClass("staff-inbox-composer-collapsed");
  expect(screen.getByLabelText("Search by name or enter phone number")).toHaveFocus();

  fireEvent.click(toggle);
  expect(toggle).toHaveTextContent("New text");
  expect(composer).toHaveClass("staff-inbox-composer-collapsed");
});

it("keeps empty composer collapsed for list filter queries like needsResponse=true", async () => {
  const { container } = setup("/admin/communications?needsResponse=true");
  await tick();
  expect(container.querySelector("#sms-compose-v2")).toHaveClass("staff-inbox-composer-collapsed");
  expect(screen.getByRole("button", { name: "New text" })).toBeInTheDocument();
});

it("keeps inline customer composer outside staff-inbox scope and always visible", () => {
  const { container } = setup("/", {
    customer: { id: "cust-1", phone: "+19415550100" },
    customerMessages: [],
  });
  expect(container.querySelector(".staff-inbox-sms")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "New text" })).not.toBeInTheDocument();
  expect(container.querySelector("#sms-compose-v2")).not.toHaveClass("staff-inbox-composer-collapsed");
});

it("puts an open chat above its reply box, and Text back keeps the chat and moves the cursor to the message", async () => {
  const { container } = setup();
  await tick();
  const composer = container.querySelector("#sms-compose-v2");
  const row = screen.getByText("Can we move Tuesday to afternoon?");
  expect(composer.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(row);
  const back = screen.getByRole("button", { name: "Back" });
  expect(back.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Text back" }));
  expect(screen.getByRole("button", { name: "Back" })).toBe(back);
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveFocus();
  // One form, the same one: never a second form under the chat.
  expect(container.querySelectorAll("#sms-compose-v2")).toHaveLength(1);
  expect(container.querySelector("#sms-compose-v2")).toBe(composer);
});

it("keeps composer visible for active conversation, reply handlers, deep links, saved drafts, and non-empty state", async () => {
  const { container } = setup();
  await tick();
  const composer = container.querySelector("#sms-compose-v2");

  // An open chat opens its reply box, so New text is not offered
  fireEvent.click(screen.getByText("Can we move Tuesday to afternoon?"));
  expect(composer).not.toHaveClass("staff-inbox-composer-collapsed");
  expect(screen.queryByRole("button", { name: "New text" })).not.toBeInTheDocument();

  // Reply handler from conversation view keeps composer open
  fireEvent.click(screen.getByRole("button", { name: "Text back" }));
  expect(composer).not.toHaveClass("staff-inbox-composer-collapsed");
});

it("opens composer automatically on prefilled query deep links and saved drafts", async () => {
  // Prefilled phone query
  window.history.replaceState({}, "", "/admin/communications?phone=9415550100");
  const first = setup("/admin/communications?phone=9415550100");
  await tick();
  expect(first.container.querySelector("#sms-compose-v2")).not.toHaveClass("staff-inbox-composer-collapsed");
  first.unmount();

  // Approval draftId deep link (even while draft loads)
  window.history.replaceState({}, "", "/admin/communications?draftId=approval-1");
  const second = setup("/admin/communications?draftId=approval-1");
  await tick();
  expect(second.container.querySelector("#sms-compose-v2")).not.toHaveClass("staff-inbox-composer-collapsed");
  second.unmount();

  // Saved empty-recipient draft in sessionStorage (fresh owner simulates reload before ownerMemory cache)
  window.history.replaceState({}, "", "/admin/communications");
  sessionStorage.setItem(SMS_DRAFT_STORAGE_KEY, JSON.stringify({
    owners: { "admin-saved": { "": { msgBody: "Saved draft body" } } },
  }));
  const third = setup("/admin/communications", {}, "admin-saved");
  await tick();
  expect(third.container.querySelector("#sms-compose-v2")).not.toHaveClass("staff-inbox-composer-collapsed");
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("Saved draft body");
});

it("treats errors, pending sends, and any non-empty compose state as active", () => {
  expect(isStaffComposerActive({ sendTiming: "now", search: "" })).toBe(false);
  expect(isStaffComposerActive({ sendTiming: "tomorrow_8", search: "" })).toBe(true);
  expect(isStaffComposerActive({ sending: true, search: "" })).toBe(true);
  expect(isStaffComposerActive({ sendResult: { ok: false, text: "Failed" }, search: "" })).toBe(true);
  expect(isStaffComposerActive({ recoveryWarning: "Storage full", search: "" })).toBe(true);
  expect(isStaffComposerActive({ toSearch: "Alice", search: "" })).toBe(true);
  expect(isStaffComposerActive({ search: "?focus=reply" })).toBe(true);
  expect(isStaffComposerActive({ search: "?needsResponse=true" })).toBe(false);
});

it("keeps a blocked sender out of the list", async () => {
  blockedNumbers = [{ number: "+19415550101", blockType: "full" }];
  setup();
  await tick();
  expect(screen.getByText("Alice Lane")).toBeInTheDocument();
  expect(screen.queryByText("Bob Marsh")).not.toBeInTheDocument();
});

it("loads messages immediately but waits for typing to stop before searching", async () => {
  setup();
  await tick(1);
  expect(screen.getByText("Alice Lane")).toBeInTheDocument();
  const requests = () => fetch.mock.calls.filter(([url]) => String(url).includes("/log?")).length;
  const count = requests();
  fireEvent.change(screen.getByLabelText("Search texts by name, phone, or message"), { target: { value: "Alice" } });
  await tick(299);
  expect(requests()).toBe(count);
  await tick(1);
  expect(requests()).toBe(count + 1);
});
