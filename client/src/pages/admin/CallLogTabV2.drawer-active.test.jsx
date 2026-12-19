// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../components/admin/Customer360ProfileV2", () => ({
  default: ({ customerId }) => <div data-testid="call-log-c360-drawer">{customerId}</div>,
}));

import CallLogTabV2 from "./CallLogTabV2";

describe("CallLogTabV2 Customer 360 drawer deactivation", () => {
  afterEach(() => {
    cleanup();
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
});
