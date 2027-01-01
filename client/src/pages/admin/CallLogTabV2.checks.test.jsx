// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import CallLogTabV2 from "./CallLogTabV2";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

// An old call whose review is finished, and a bounced email filed a check on it since. The call list does not hold it.
const OLD = { id: "11111111-1111-4111-8111-111111111111", direction: "inbound", from_phone: "+19415550101", answered_by: "human",
  customer_id: "cust-1", first_name: "Nora", last_name: "Older", review_status: "resolved", created_at: "2025-03-01T15:00:00Z", checks: ["email_bounce_reverify"] };
const CARD = { id: "card-1", call_log_id: OLD.id, reason_code: "email_bounce_reverify", severity: "blocking", status: "open", payload: {}, summary: "The email bounced." };

// The list sends a short row. The call's words come when it is opened.
const WHOLE = { ...OLD, checks: undefined, transcription: "Agent: Thank you for calling Waves." };
let openedCall;

beforeEach(() => {
  openedCall = () => [WHOLE];
  _resetAdminReadCacheForTests();
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = String(url);
    let body = {};
    if (path.includes("/ai/admin/calls?")) body = { calls: path.includes("checks=1") ? [OLD] : path.includes(`id=${OLD.id}`) ? openedCall() : [] };
    else if (path.includes("/admin/triage?")) body = { items: path.includes(`call_log_id=${OLD.id}`) ? [CARD] : [] };
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const openCheck = async () => {
  render(<MemoryRouter><CallLogTabV2 active view="checks" /></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", { name: /^Nora Older/ }));
};

it("shows the check on a call whose review was already finished", async () => {
  await openCheck();
  expect(await screen.findByText("The email bounced.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Resolve" })).toBeInTheDocument();
});

it("keeps the Call question open for a call the call list does not hold", async () => {
  await openCheck();
  const groups = await screen.findAllByRole("group");
  const call = groups.map((group) => within(group).queryByRole("button", { name: "Call" })).find(Boolean);
  fireEvent.click(call);
  await act(async () => {});
  expect(screen.getByRole("dialog")).toHaveTextContent("Call Nora Older");
});

const checkLoads = () => fetch.mock.calls.filter(([url]) => String(url).includes("checks=1")).length;
const page = (active) => <MemoryRouter><CallLogTabV2 active={active} view="checks" /></MemoryRouter>;

it("loads the Check list once when opened, and once more on coming back to it", async () => {
  const { rerender } = render(page(true));
  await screen.findByRole("button", { name: /^Nora Older/ });
  await act(async () => {});
  expect(checkLoads()).toBe(1);

  rerender(page(false));
  await act(async () => {});
  expect(checkLoads()).toBe(1);

  rerender(page(true));
  await act(async () => {});
  expect(checkLoads()).toBe(2);
});

it("reads the whole call only when it is opened, and once", async () => {
  const wholeReads = () => fetch.mock.calls.filter(([url]) => String(url).includes(`/ai/admin/calls?id=${OLD.id}`)).length;
  render(page(true));
  const row = await screen.findByRole("button", { name: /^Nora Older/ });
  expect(wholeReads()).toBe(0);
  fireEvent.click(row);
  fireEvent.click(await screen.findByRole("button", { name: /Transcript/ }));
  expect(screen.getByText(/Thank you for calling Waves/)).toBeInTheDocument();
  fireEvent.click(row);
  fireEvent.click(row);
  await act(async () => {});
  expect(wholeReads()).toBe(1);
});

it("says so when the opened call does not load, and tries again", async () => {
  openedCall = () => [];
  await openCheck();
  expect(await screen.findByText("Could not load this call.")).toBeInTheDocument();
  openedCall = () => [WHOLE];
  fireEvent.click(screen.getByRole("button", { name: /Retry|Try again/ }));
  expect(await screen.findByText("The email bounced.")).toBeInTheDocument();
});

it("takes the call off the list once its last check is answered", async () => {
  const answer = fetch.getMockImplementation();
  let settled = false;
  fetch.mockImplementation(async (url, options) => {
    if (options?.method && options.method !== "GET") settled = true;
    if (settled && /checks=1|admin\/triage\?/.test(String(url))) return { ok: true, status: 200, headers: new Headers(), json: async () => ({ calls: [], items: [] }) };
    return answer(url, options);
  });
  await openCheck();
  fireEvent.click(await screen.findByRole("button", { name: "Resolve" }));
  expect(await screen.findByText("No calls to check")).toBeInTheDocument();
  expect(screen.queryByText("Nora Older")).not.toBeInTheDocument();
});
