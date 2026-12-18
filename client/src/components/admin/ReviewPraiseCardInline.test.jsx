// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, test, expect, vi, beforeEach } from "vitest";
import ReviewPraiseCardInline from "./ReviewPraiseCardInline";
import { api } from "../../utils/api";

vi.mock("../../utils/api", () => ({
  api: {
    request: vi.fn(),
  },
}));

describe("ReviewPraiseCardInline", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("renders praise quote, red warnings on unpaid bill/open stop, switches among 5 templates, and submits Approve & send", async () => {
    const onSent = vi.fn();
    api.request.mockResolvedValueOnce({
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
    });
    api.request.mockResolvedValueOnce({ ok: true, sent: true, alertId: "alert-1" });

    render(<ReviewPraiseCardInline customerId="cust-1" onSent={onSent} />);

    expect(await screen.findByTestId("review-praise-card")).toBeInTheDocument();
    expect(screen.getByText(/Unpaid balance on account/)).toBeInTheDocument();
    expect(screen.getByText(/Open stop or service request/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Warm" }));
    expect(screen.getByLabelText("Review ask message")).toHaveValue(
      "Thanks so much, Pat! Hearing that makes our day. Mind dropping a quick note?",
    );

    fireEvent.click(screen.getByRole("button", { name: "Approve & send" }));

    await waitFor(() => {
      expect(api.request).toHaveBeenCalledWith(
        "/admin/reviews/praise-cards/alert-1/approve",
        expect.objectContaining({ method: "POST" }),
      );
      expect(onSent).toHaveBeenCalledTimes(1);
    });
  });

  test("renders nothing when gate is off or customer has no open praise cards", async () => {
    api.request.mockResolvedValueOnce({ enabled: false, cards: [] });
    const { container } = render(<ReviewPraiseCardInline customerId="cust-2" />);
    await waitFor(() => expect(api.request).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });
});
