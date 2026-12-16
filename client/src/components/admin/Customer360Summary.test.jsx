// @vitest-environment jsdom
// Latest communication card: a technician's thread loads from the SMS log (its own customers only), so the card
// shows the latest text like an admin's. Access notes: a technician is pointed to the visit card.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Customer360Summary from "./Customer360Summary";

afterEach(cleanup);

function renderSummary(props) {
  return render(
    <Customer360Summary
      isAdmin={false}
      customer={{ id: "customer-a", phone: "+19415550100" }}
      upcoming={[]}
      services={[]}
      comms={[]}
      commsLoading={false}
      commsError={null}
      balance={null}
      unread={0}
      preferences={{}}
      alerts={[]}
      onMessage={vi.fn()}
      onTab={vi.fn()}
      onViewServices={vi.fn()}
      discounts={[]}
      referral={null}
      {...props}
    />,
  );
}

describe("Customer360Summary latest communication", () => {
  it("shows a non-admin the latest text, as the technician thread now loads", () => {
    renderSummary({
      isAdmin: false,
      comms: [{ id: "m1", channel: "sms", direction: "inbound", body: "Gate is open", createdAt: "2026-11-03T15:00:00Z" }],
    });

    expect(screen.queryByText("Message history requires admin access.")).not.toBeInTheDocument();
    expect(screen.getByText("Gate is open")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open conversation" })).toBeInTheDocument();
  });

  it("keeps the retry hint for an admin whose history failed to load", () => {
    renderSummary({ isAdmin: true, commsError: "Network error" });

    expect(
      screen.getByText("Communication history is unavailable. Open the conversation to retry."),
    ).toBeInTheDocument();
  });
});

describe("Customer360Summary access notes", () => {
  it("points a technician to the visit card instead of claiming no instructions exist", () => {
    renderSummary({ isAdmin: false });

    expect(screen.queryByText("No access instructions recorded.")).not.toBeInTheDocument();
    expect(screen.getByText(/show on the visit card on the day of service/)).toBeInTheDocument();
  });

  it("keeps the empty-state line for an admin", () => {
    renderSummary({ isAdmin: true });

    expect(screen.getByText("No access instructions recorded.")).toBeInTheDocument();
  });
});

describe("Customer360Summary arrival window display", () => {
  it("shows planned arrival beside the 2-hour arrival window when planned_arrival_min is present", () => {
    renderSummary({
      isAdmin: true,
      upcoming: [{
        id: "svc-1",
        service_type: "Quarterly Pest Control Service",
        scheduled_date: "2026-12-05",
        window_start: "09:00:00",
        window_end: "10:00:00",
        planned_arrival_min: 9 * 60 + 50,
        technician_name: "Adam",
        status: "confirmed",
      }],
    });

    expect(screen.getByText(/Planned ~9:50 AM · 9:00–11:00 AM window/)).toBeInTheDocument();
  });

  it("shows the 2-hour arrival window when planned arrival is absent", () => {
    renderSummary({
      isAdmin: true,
      upcoming: [{
        id: "svc-2",
        service_type: "Quarterly Pest Control Service",
        scheduled_date: "2026-12-05",
        window_start: "14:00:00",
        window_end: "15:00:00",
        technician_name: "Adam",
        status: "confirmed",
      }],
    });

    expect(screen.getByText(/2:00–4:00 PM arrival window/)).toBeInTheDocument();
  });
});

describe("Customer360Summary at-a-glance visibility and jumps", () => {
  it("shows next visit, latest service, and verified open balance for office users", () => {
    const onTab = vi.fn();
    renderSummary({
      isAdmin: true,
      upcoming: [{ id: "u1", service_type: "Quarterly Pest", scheduled_date: "2026-12-20" }],
      services: [{ id: "s1", service_type: "Lawn Care", service_date: "2026-11-10" }],
      balance: { complete: true, openBalance: 145.5, overdueCount: 1, overdueBalance: 145.5 },
      onTab,
    });

    const glance = screen.getByRole("region", { name: "At a glance" });
    expect(within(glance).getByText("Dec 20")).toBeInTheDocument();
    expect(within(glance).getByText("Nov 10")).toBeInTheDocument();
    const balanceButton = within(glance).getByRole("button", { name: /Balance/ });
    expect(balanceButton).toHaveTextContent("$145.50");
    expect(balanceButton).toHaveTextContent("1 overdue");
    fireEvent.click(balanceButton);
    expect(onTab).toHaveBeenCalledWith("billing");
  });

  it("never guesses or treats unverified balance as $0.00 for office users", () => {
    const { rerender } = renderSummary({ isAdmin: true, balance: { complete: false, openBalance: 0 } });
    const glance = screen.getByRole("region", { name: "At a glance" });
    expect(within(glance).getByText("Unverified")).toBeInTheDocument();
    expect(within(glance).queryByText("$0.00")).not.toBeInTheDocument();

    rerender(
      <Customer360Summary
        isAdmin
        customer={{ id: "customer-a", phone: "+19415550100" }}
        upcoming={[]}
        services={[]}
        comms={[]}
        commsLoading={false}
        commsError={null}
        balance={{ complete: true, openBalance: 0, overdueCount: 0, overdueBalance: 0 }}
        unread={0}
        preferences={{}}
        alerts={[]}
        onMessage={vi.fn()}
        onTab={vi.fn()}
        onViewServices={vi.fn()}
        discounts={[]}
        referral={null}
      />,
    );
    expect(within(screen.getByRole("region", { name: "At a glance" })).getByText("$0.00")).toBeInTheDocument();
  });

  it("hides balance from non-admins even when complete balance data is passed", () => {
    renderSummary({
      isAdmin: false,
      balance: { complete: true, openBalance: 145.5, overdueCount: 1, overdueBalance: 145.5 },
    });

    const glance = screen.getByRole("region", { name: "At a glance" });
    expect(within(glance).queryByText("Balance")).not.toBeInTheDocument();
    expect(within(glance).queryByText("$145.50")).not.toBeInTheDocument();
  });

  it("wires Notes, Conversation, and History quick-access jumps and hides Conversation without phone", () => {
    const onTab = vi.fn();
    const onMessage = vi.fn();
    const onViewServices = vi.fn();
    renderSummary({ isAdmin: false, unread: 2, onTab, onMessage, onViewServices });

    const jumps = screen.getByRole("group", { name: "Quick access" });
    fireEvent.click(within(jumps).getByRole("button", { name: "Notes" }));
    fireEvent.click(within(jumps).getByRole("button", { name: /Conversation/ }));
    fireEvent.click(within(jumps).getByRole("button", { name: "History" }));

    expect(onTab).toHaveBeenCalledWith("comms");
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onViewServices).toHaveBeenCalledTimes(1);

    cleanup();
    renderSummary({ isAdmin: true, customer: { id: "customer-b", phone: "" } });
    expect(within(screen.getByRole("group", { name: "Quick access" })).queryByRole("button", { name: /Conversation/ })).not.toBeInTheDocument();
  });
});
