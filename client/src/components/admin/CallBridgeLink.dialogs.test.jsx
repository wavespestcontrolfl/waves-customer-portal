// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import CallBridgeLink, { callViaBridge } from "./CallBridgeLink";

vi.mock("../../hooks/useStaffCallAccess", () => ({ useCanAccessCalls: () => true }));

const phone = "+15555550101";
const button = (name) => screen.getByRole("button", { name });

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true }) }));
});
afterEach(() => {
  cleanup();
  localStorage.removeItem("waves_admin_token");
  vi.unstubAllGlobals();
});

it("closes a standalone customer header callback when the profile changes", async () => {
  const { default: Profile } = await import("./Customer360ProfileV2");
  const { IntelligenceBarPageDataProvider, useIntelligenceBarActions } = await import("../../hooks/useIntelligenceBarPageData");
  let refresh, livePhone = phone;
  function Trigger() {
    const { notifyMutation } = useIntelligenceBarActions();
    refresh = () => notifyMutation({ id: "sample-save", customer_id: "fixture-a" });
    return null;
  }
  localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
  localStorage.setItem("waves_admin_token", "fixture");
  fetch.mockImplementation(async (url) => {
    const id = String(url).match(/customers\/(fixture-[ab])$/)?.[1];
    const body = id ? {
      customer: { id, firstName: "Sam", lastName: "Sample", phone: livePhone, active: true, address: {} },
      notificationPrefs: {}, preferences: {}, healthScore: {}, services: [], invoices: [], scheduled: [],
      accountProperties: [], cards: [], paymentMethodConsents: [], payments: [], customerDiscounts: [],
      contracts: [], photos: [], complianceRecords: [], annualPrepayTerms: [], upcomingScheduled: [],
    } : { comms: [], composerComms: [], hasMore: false };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    render(<MemoryRouter><IntelligenceBarPageDataProvider>
      <Trigger /><Profile customerId="fixture-a" onClose={() => {}} />
    </IntelligenceBarPageDataProvider></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Call" }));
    const approval = await screen.findByRole("dialog", { name: "Confirmation" });
    expect(approval).toHaveTextContent(phone);
    livePhone = "+15555550102";
    await act(async () => { refresh(); });
    await waitFor(() => expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/customers/fixture-a")).length).toBeGreaterThan(1));
    await waitFor(() => expect(approval).not.toBeInTheDocument());
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/communications/call"))).toBe(false);
  } finally {
    localStorage.removeItem("waves_admin_user");
  }
}, 20000);

it("with no signal says so, before it asks", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValueOnce(false);
  render(<CallBridgeLink phone={phone} />);
  fireEvent.click(button("Call " + phone));
  expect(await screen.findByText("No signal. The call was not started.")).toBeInTheDocument();
  await act(async () => fireEvent.click(button("OK")));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("requires the current contact's approval and cancels when the button leaves", async () => {
  const view = render(<CallBridgeLink phone={phone} />);
  const open = () => fireEvent.click(button("Call " + phone));
  open();
  await act(async () => fireEvent.click(button("Cancel")));
  expect(fetch).not.toHaveBeenCalled();
  open();
  view.rerender(<CallBridgeLink phone="+15555550202" />);
  await act(async () => fireEvent.click(button("Call")));
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(button("Call +15555550202"));
  await act(async () => view.unmount());
  expect(fetch).not.toHaveBeenCalled();
});

it("asks once even from a closed menu, preserves the approved payload and shows failure", async () => {
  fetch.mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: "Unavailable" }) });
  const start = () => callViaBridge(phone, "Fixture", "+15555550142", "fixture-id", "visit");
  let result;
  act(() => { result = start(); void start(); });
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await result;
  expect(fetch).not.toHaveBeenCalled();
  act(() => { result = start(); void start(); });
  fireEvent.click(await screen.findByRole("button", { name: "Call" }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
    to: phone, fromNumber: "+15555550142", customerIdHint: "fixture-id", onSiteVisitId: "visit",
  });
  expect(await screen.findByText("Call failed: Unavailable")).toBeVisible();
  fireEvent.click(button("OK"));
  await result;
  expect(screen.queryByRole("dialog")).toBeNull();
});

function changeToken(next) {
  const key = "waves_admin_token";
  const oldValue = localStorage.getItem(key);
  if (next) localStorage.setItem(key, next);
  else localStorage.removeItem(key);
  window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue: next }));
}

it.each([null, "other-account"])("removes the independent call dialog on a staff change (%s)", async (next) => {
  localStorage.setItem("waves_admin_token", "original");
  let result;
  act(() => { result = callViaBridge(phone, "Fixture"); });
  await screen.findByRole("button", { name: "Call" });
  await act(async () => changeToken(next));
  expect(screen.queryByRole("dialog")).toBeNull();
  await result;
  expect(fetch).not.toHaveBeenCalled();
});

it("dismisses a quick call when navigating within the same staff shell", async () => {
  render(<div className="admin-shell-v2" />);
  const original = window.location.href;
  let result;
  act(() => { result = callViaBridge(phone, "Fixture"); });
  await screen.findByRole("button", { name: "Call" });
  try {
    await act(async () => {
      window.history.replaceState(null, "", "/admin/customers?customerId=other");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    await result;
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    window.history.replaceState(null, "", original);
    const cancel = screen.queryByRole("button", { name: "Cancel" });
    if (cancel) await act(async () => fireEvent.click(cancel));
  }
});

it("removes the independent dialog when the staff shell unmounts", async () => {
  const view = render(<div className="admin-shell-v2" />);
  localStorage.setItem("waves_admin_token", "original");
  let result;
  act(() => { result = callViaBridge(phone, "Fixture"); });
  await screen.findByRole("button", { name: "Call" });
  view.unmount();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await result;
  expect(fetch).not.toHaveBeenCalled();
});

it("uses the renewed session for the same staff member after explicit approval", async () => {
  const claims = { type: "access", technicianId: "fixture", tokenVersion: 2, role: "admin", exp: Math.floor(Date.now() / 1000) + 3600 };
  const token = (name) => "fixture." + btoa(JSON.stringify(claims)) + "." + name;
  localStorage.setItem("waves_admin_token", token("old"));
  let result;
  act(() => { result = callViaBridge(phone, "Fixture"); });
  await screen.findByRole("button", { name: "Call" });
  await act(async () => changeToken(token("renewed")));
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(button("Call"));
  await result;
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer " + token("renewed"));
});

it.each([500, 503, 429, 408])("does not treat a JSON %s response as proof the phone is not ringing", async (status) => {
  fetch.mockResolvedValue({ ok: false, status, json: async () => ({ error: "Unavailable" }) });
  let result;
  act(() => { result = callViaBridge(phone, "Fixture"); });
  fireEvent.click(await screen.findByRole("button", { name: "Call" }));
  await screen.findByRole("button", { name: "OK" });
  const warning = screen.getByRole("dialog").textContent;
  await act(async () => { fireEvent.click(button("OK")); await result; });
  expect(warning).toMatch(/Check your phone before trying again/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("bounds a stalled call, warns before retry and releases other call buttons", async () => {
  fetch.mockImplementationOnce((_, { signal }) => new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
  }));
  const approve = vi.fn().mockResolvedValue(true);
  let pending;
  vi.useFakeTimers();
  try {
    await act(async () => {
      pending = callViaBridge(phone, "Fixture", null, null, null, approve);
      await vi.advanceTimersByTimeAsync(30000);
    });
  } finally {
    vi.useRealTimers();
  }
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await screen.findByText(/Check your phone before trying again/)).toBeVisible();
  await act(async () => { fireEvent.click(button("OK")); await pending; });
  await callViaBridge("+15555550109", "Second", null, null, null, approve);
  expect(approve).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(2);
});
