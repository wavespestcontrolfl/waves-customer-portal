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

let messages, blockedNumbers, statsHandler, sendHandler;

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
  statsHandler = () => jsonResponse({ totalSent: 12, totalReceived: 8, channelStats: [{ type: "auto_reply", sent: 3 }] });
  sendHandler = () => jsonResponse({ sent: true, providerMessageId: "SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    const parsed = new URL(String(url), "http://localhost");
    if (parsed.pathname.endsWith("/log")) return jsonResponse({ messages, hasMore: false, page: 1 });
    if (parsed.pathname.endsWith("/blocked-numbers")) return jsonResponse({ numbers: blockedNumbers });
    if (parsed.pathname.endsWith("/stats")) return statsHandler(init?.signal);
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

it("defaults the empty staff composer collapsed on phone while keeping the form mounted and toggle accessible", async () => {
  const { container } = setup();
  await tick();

  expect(container.querySelector(".staff-inbox-sms")).toBeInTheDocument();
  const composer = container.querySelector("#sms-compose-v2");
  expect(composer).toHaveClass("staff-inbox-composer-collapsed");
  // Hidden fields and recipient lock guard stay mounted
  expect(screen.getByRole("textbox", { name: "Text message" })).toBeDisabled();
  expect(container.querySelector('input[type="file"]')).toBeDisabled();

  const toggle = screen.getByRole("button", { name: "New text" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(toggle).toHaveAttribute("aria-controls", "sms-compose-v2");
  expect(toggle).toHaveClass("md:hidden", "staff-inbox-new-text");
  expect(screen.getByRole("button", { name: "Refresh messages" })).toBeInTheDocument();
  expect(screen.getByText("Updates automatically while this inbox is open.")).toHaveClass("hidden", "md:inline");

  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(composer).not.toHaveClass("staff-inbox-composer-collapsed");

  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(composer).toHaveClass("staff-inbox-composer-collapsed");
});

it("keeps empty composer collapsed for list filter queries like needsResponse=true", async () => {
  const { container } = setup("/admin/communications?needsResponse=true");
  await tick();
  expect(container.querySelector("#sms-compose-v2")).toHaveClass("staff-inbox-composer-collapsed");
  expect(screen.getByRole("button", { name: "New text" })).toHaveAttribute("aria-expanded", "false");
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

it("keeps composer visible for active conversation, reply handlers, deep links, saved drafts, and non-empty state", async () => {
  const { container } = setup();
  await tick();
  const composer = container.querySelector("#sms-compose-v2");
  const toggle = screen.getByRole("button", { name: "New text" });

  // Active conversation opens composer
  fireEvent.click(screen.getByText("Can we move Tuesday to afternoon?"));
  expect(composer).not.toHaveClass("staff-inbox-composer-collapsed");
  expect(toggle).toHaveAttribute("aria-expanded", "true");

  expect(toggle).toHaveTextContent("View composer");
  fireEvent.click(toggle);
  expect(composer).not.toHaveClass("staff-inbox-composer-collapsed");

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

it("decouples optional stats so pending or failed stats never block threads or render bogus 0s, and keeps blocked filtering", async () => {
  let resolveStats;
  let statsSignal;
  blockedNumbers = [{ number: "+19415550101", blockType: "full" }];
  statsHandler = (signal) => {
    statsSignal = signal;
    return new Promise((resolve) => { resolveStats = resolve; });
  };

  const view = setup();
  await tick();

  // Thread list renders immediately while stats is still pending; blocked sender is filtered out
  expect(screen.getByText("Alice Lane")).toBeInTheDocument();
  expect(screen.queryByText("Bob Marsh")).not.toBeInTheDocument();
  // No bogus 0 stat cards while stats is pending
  expect(screen.queryByRole("button", { name: /Sent This Month/ })).not.toBeInTheDocument();

  // Once stats resolves, cards appear with real counts
  await act(async () => {
    resolveStats(jsonResponse({ totalSent: 12, totalReceived: 8, channelStats: [{ type: "auto_reply", sent: 3 }] }));
  });
  expect(screen.getByRole("button", { name: /Sent This Month/ })).toHaveTextContent("12");

  // Unmount aborts an in-flight refresh stats request cleanly
  statsHandler = (signal) => {
    statsSignal = signal;
    return new Promise(() => {});
  };
  fireEvent.click(screen.getByRole("button", { name: "Refresh messages" }));
  await tick(50);
  expect(statsSignal.aborted).toBe(false);
  view.unmount();
  expect(statsSignal.aborted).toBe(true);
});

it("shows unavailable feedback without bogus 0s when initial stats fails", async () => {
  statsHandler = () => Promise.reject(new Error("Stats timeout"));
  setup();
  await tick();
  expect(screen.getByText("Alice Lane")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Activity counts are unavailable");
  expect(screen.queryByRole("button", { name: /Sent This Month/ })).not.toBeInTheDocument();
});

it("loads messages immediately but waits for typing to stop before searching", async () => {
  setup();
  await tick(1);
  expect(screen.getByText("Alice Lane")).toBeInTheDocument();
  const requests = () => fetch.mock.calls.filter(([url]) => String(url).includes("/log?")).length;
  const count = requests();
  fireEvent.change(screen.getByPlaceholderText(/Search all SMS/), { target: { value: "Alice" } });
  await tick(299);
  expect(requests()).toBe(count);
  await tick(1);
  expect(requests()).toBe(count + 1);
});
