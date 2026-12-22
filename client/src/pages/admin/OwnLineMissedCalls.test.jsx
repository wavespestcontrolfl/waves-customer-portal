// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import OwnLineMissedCalls from "./OwnLineMissedCalls";

let calls;
let ok;
beforeEach(() => {
  ok = true;
  localStorage.setItem("waves_admin_token", "synthetic-token");
  URL.createObjectURL = vi.fn(() => "blob:x"); URL.revokeObjectURL = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (url) => (String(url).endsWith("/voicemail")
    ? new Response("audio") : new Response(JSON.stringify({ calls }), { status: ok ? 200 : 503, headers: { "Content-Type": "application/json" } }))));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

it("lists the calls and plays a voicemail through the technician's own route", async () => {
  calls = [{ id: "c1", at: "2026-12-21T15:00:00Z", caller: "Avery Example", voicemail: { seconds: 20 } },
    { id: "c2", at: "2026-12-21T14:00:00Z", caller: "(555) 555-0111", voicemail: null }];
  render(<OwnLineMissedCalls />);
  expect(await screen.findByText("Avery Example")).toBeInTheDocument();
  expect(screen.getByText(/^Missed call · Mon, Dec 21, 9:00/)).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "Play voicemail" })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Play voicemail" }));
  await waitFor(() => expect(fetch.mock.calls.some(([u]) => String(u).endsWith("/tech/line/missed-calls/c1/voicemail"))).toBe(true));
  expect(fetch.mock.calls.some(([u]) => String(u).includes("call-recordings"))).toBe(false);
});

it("shows nothing when there are none, and says so when they did not load", async () => {
  calls = [];
  const { container, unmount } = render(<OwnLineMissedCalls />);
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(container).toBeEmptyDOMElement();
  unmount();
  ok = false;
  render(<OwnLineMissedCalls />);
  expect(await screen.findByText("Your missed calls did not load.")).toBeInTheDocument();
});
