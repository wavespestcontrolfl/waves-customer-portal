// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
  vi.unstubAllGlobals();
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
  fetch.mockResolvedValue({ ok: false, json: async () => ({ error: "Unavailable" }) });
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
