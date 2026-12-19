// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Link, MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../components/admin/Customer360ProfileV2", () => ({
  default: ({ customerId }) => <div data-testid="call-log-c360-drawer">{customerId}</div>,
}));

import CallLogTabV2 from "./CallLogTabV2";

function RetainedCallsHarness() {
  const location = useLocation();
  const isCalls = location.hash.includes("tab=calls");
  return (
    <div>
      <Link to="/admin/communications#tab=queue">Go Queue</Link>
      <Link to="/admin/communications#tab=calls&call=call-router-deep">Open Queued Call</Link>
      <div hidden={!isCalls}>
        <CallLogTabV2 active={isCalls} />
      </div>
    </div>
  );
}

describe("CallLogTabV2 Customer 360 drawer deactivation and router hash sync", () => {
  afterEach(() => {
    cleanup();
    window.location.hash = "";
    vi.unstubAllGlobals();
  });

  it("unmounts the portaled Customer 360 drawer when the Calls tab becomes inactive", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => ({
        ok: true,
        json: async () =>
          String(url).includes("/ai/admin/calls") && !String(url).includes("route-calibration")
            ? {
                calls: [
                  {
                    id: "call-linked",
                    customer_id: "cust-42",
                    first_name: "Elena",
                    last_name: "Vance",
                    direction: "inbound",
                    from_phone: "+19415550142",
                    answered_by: "human",
                    created_at: new Date().toISOString(),
                  },
                ],
              }
            : {},
      })),
    );

    const { rerender } = render(
      <MemoryRouter>
        <CallLogTabV2 active={true} />
      </MemoryRouter>,
    );

    const callerBtn = await screen.findByRole("button", { name: "Elena Vance" });
    fireEvent.click(callerBtn);
    expect(await screen.findByTestId("call-log-c360-drawer")).toHaveTextContent("cust-42");

    rerender(
      <MemoryRouter>
        <CallLogTabV2 active={false} />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("call-log-c360-drawer")).not.toBeInTheDocument();
  });

  it("synchronizes focusCallId when React Router navigates to a #tab=calls&call=<id> link without remounting", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const u = String(url);
        if (u.includes("/ai/admin/calls?id=call-router-deep")) {
          return {
            ok: true,
            json: async () => ({
              calls: [
                {
                  id: "call-router-deep",
                  first_name: "Router",
                  last_name: "Target",
                  direction: "inbound",
                  from_phone: "+19415550188",
                  answered_by: "missed",
                  created_at: new Date().toISOString(),
                },
              ],
            }),
          };
        }
        if (u.includes("/ai/admin/calls") && !u.includes("route-calibration")) {
          return {
            ok: true,
            json: async () => ({
              calls: [
                {
                  id: "call-initial",
                  first_name: "Initial",
                  last_name: "Caller",
                  direction: "inbound",
                  from_phone: "+19415550101",
                  answered_by: "human",
                  created_at: new Date().toISOString(),
                },
              ],
            }),
          };
        }
        return { ok: true, json: async () => ({}) };
      }),
    );

    render(
      <MemoryRouter initialEntries={["/admin/communications#tab=calls"]}>
        <RetainedCallsHarness />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Initial Caller")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Go Queue" }));
    fireEvent.click(screen.getByRole("link", { name: "Open Queued Call" }));

    await waitFor(() =>
      expect(fetch.mock.calls.some(([url]) => String(url).includes("/ai/admin/calls?id=call-router-deep"))).toBe(true),
    );
    expect(await screen.findByText("Router Target")).toBeInTheDocument();
  });
});
