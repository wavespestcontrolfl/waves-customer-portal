// @vitest-environment jsdom
// Swipe a conversation left for Call and Book (owner 2026-12-26). The slide itself is the browser's own scroll.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SmsTab } from "./CommunicationsPageV2";
import { callViaBridge } from "../../components/admin/CallBridgeLink";

vi.mock("../../components/admin/CallBridgeLink", async (original) => ({ ...await original(), callViaBridge: vi.fn() }));

const line = "+19413187612";
const inbound = (extra) => ({
  id: "m1", from: "+15005550006", to: line, direction: "inbound", body: "Can you come by?", isRead: true,
  createdAt: "2024-07-01T12:00:00Z", customerId: "cust-1", customerName: "Sample Contact", ...extra,
});
let messages;
const tick = async (ms = 350) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function openList(user = { role: "admin" }) {
  render(
    <MemoryRouter><Routes>
      <Route element={<Outlet context={{ phoneLists: true, user: { id: "fixture", ...user } }} />}>
        <Route path="*" element={<SmsTab active />} />
      </Route>
    </Routes></MemoryRouter>,
  );
  await tick();
}
const actions = (name = "Sample Contact") => screen.queryByRole("group", { name: `Actions for ${name}` });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.setItem("waves_admin_token", "synthetic-token");
  sessionStorage.clear();
  messages = [inbound()];
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const data = String(url).includes("/log") ? { messages, hasMore: false, page: 1 } : {};
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("one known customer gets Call and Book, and Call goes through the bridge", async () => {
  await openList();
  const row = within(actions());
  expect(row.getByRole("link", { name: "Book" })).toHaveAttribute("href", "/admin/dispatch?tab=schedule&customer=cust-1&chooseTime=1");
  fireEvent.click(row.getByRole("button", { name: "Call" }));
  expect(callViaBridge).toHaveBeenCalledExactlyOnceWith("+15005550006", "Sample Contact", line, "cust-1");
});

it("an unknown number gets only Call", async () => {
  messages = [inbound({ customerId: null, customerName: null })];
  await openList();
  const row = within(screen.getByRole("group", { name: /^Actions for/ }));
  expect(row.getByRole("button", { name: "Call" })).toBeInTheDocument();
  expect(row.queryByRole("link", { name: "Book" })).not.toBeInTheDocument();
});

it("a technician never gets Book, and one who may not call gets no buttons at all", async () => {
  await openList({ role: "technician" });
  expect(screen.getByText("Can you come by?")).toBeInTheDocument();
  expect(actions()).not.toBeInTheDocument();
  cleanup();
  await openList({ role: "technician", canUseOfficeMessages: true });
  expect(within(actions()).getByRole("button", { name: "Call" })).toBeInTheDocument();
  expect(within(actions()).queryByRole("link", { name: "Book" })).not.toBeInTheDocument();
});

it("a tap on a row that is open closes it instead of opening the conversation", async () => {
  await openList();
  const slider = actions().parentElement;
  slider.scrollTo = vi.fn();
  slider.scrollLeft = 160;
  fireEvent.click(screen.getByText("Can you come by?"));
  expect(slider.scrollTo).toHaveBeenCalledWith({ left: 0, behavior: "smooth" });
  expect(actions()).toBeInTheDocument();
  slider.scrollLeft = 0;
  fireEvent.click(screen.getByText("Can you come by?"));
  await tick();
  expect(actions()).not.toBeInTheDocument();
});
