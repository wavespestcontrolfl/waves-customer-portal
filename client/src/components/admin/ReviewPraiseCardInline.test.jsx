// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import ReviewPraiseCardInline from "./ReviewPraiseCardInline";

function mockJsonResponse(body, ok = true, status = 200) {
  return Promise.resolve({ ok, status, json: () => Promise.resolve(body) });
}

describe("ReviewPraiseCardInline", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem("waves_admin_token", "test-admin-jwt");
    global.fetch = vi.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    localStorage.removeItem("waves_admin_token");
  });

  test("authenticates with waves_admin_token, renders warnings & templates, and submits Approve & send", async () => {
    const onSent = vi.fn();
    global.fetch
      .mockImplementationOnce(() => mockJsonResponse({
        enabled: true,
        cards: [
          {
            alertId: "alert-1",
            customerId: "cust-1",
            quote: "Great job Adam..haven't seen a one.",
            customerName: "Pat Rivera",
            firstName: "Pat",
            hasActiveCheckinSequence: true,
            hasUnpaidBill: true,
            hasOpenStop: true,
            defaultTemplateId: "praise_quick",
            templates: [
              { id: "praise_quick", label: "Quick", body: "Hi Pat, glad to hear that! Got 20 seconds to share how it went with Waves?" },
              { id: "praise_warm", label: "Warm", body: "Thanks so much, Pat! Hearing that makes our day. Mind dropping a quick note?" },
            ],
          },
        ],
      }))
      .mockImplementationOnce(() => mockJsonResponse({ ok: true, sent: true, alertId: "alert-1" }));

    render(<ReviewPraiseCardInline customerId="cust-1" onSent={onSent} />);

    expect(await screen.findByTestId("review-praise-card")).toBeInTheDocument();
    expect(screen.getByText(/Unpaid balance on account/)).toBeInTheDocument();
    expect(screen.getByText(/Open stop or service request/)).toBeInTheDocument();
    expect(global.fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer test-admin-jwt");

    fireEvent.click(screen.getByRole("button", { name: "Warm" }));
    expect(screen.getByLabelText("Review ask message")).toHaveValue(
      "Thanks so much, Pat! Hearing that makes our day. Mind dropping a quick note?",
    );

    fireEvent.click(screen.getByRole("button", { name: "Approve & send" }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/admin/reviews/praise-cards/alert-1/approve"),
        expect.objectContaining({ method: "POST" }),
      );
      expect(onSent).toHaveBeenCalledTimes(1);
    });
  });

  test("immediately clears previous customer card while switching recipients", async () => {
    let resolveSecond;
    global.fetch
      .mockImplementationOnce(() => mockJsonResponse({
        enabled: true,
        cards: [{ alertId: "alert-a", customerId: "cust-a", quote: "Awesome work", templates: [{ id: "praise_quick", label: "Quick", body: "Hi Pat!" }] }],
      }))
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));

    const { rerender } = render(<ReviewPraiseCardInline customerId="cust-a" />);
    expect(await screen.findByTestId("review-praise-card")).toBeInTheDocument();

    rerender(<ReviewPraiseCardInline customerId="cust-b" />);
    expect(screen.queryByTestId("review-praise-card")).not.toBeInTheDocument();
    resolveSecond({ ok: true, status: 200, json: () => Promise.resolve({ enabled: true, cards: [] }) });
  });

  test("renders nothing when gate is off or customer has no open praise cards", async () => {
    global.fetch.mockImplementationOnce(() => mockJsonResponse({ enabled: false, cards: [] }));
    const { container } = render(<ReviewPraiseCardInline customerId="cust-2" />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });
});
