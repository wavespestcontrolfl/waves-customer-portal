// @vitest-environment jsdom
import React, { useState } from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Customer360Activity from "./Customer360Activity";

afterEach(cleanup);

const show = (kind) => fireEvent.click(within(screen.getByRole("group", { name: "Show" })).getByRole("button", { name: kind }));

function History({ timeline }) {
  const [filter, onFilter] = useState("all");
  const [search, onSearch] = useState("");
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const selected = timeline.filter((item) => (filter === "all" || item.type === filter) && terms.every((term) => `${item.title || ""} ${item.description || ""}`.toLowerCase().includes(term)));
  return <Customer360Activity search={search} onSearch={onSearch} timeline={selected} filter={filter} onFilter={onFilter} error={false} retrying={false} onRetry={() => {}} />;
}

describe("Customer 360 activity", () => {
  it("keeps history beyond the former 30-event cutoff reachable after filtering", () => {
    const timeline = Array.from({ length: 46 }, (_, index) => ({ type: index === 45 ? "activity" : "sms", title: index === 45 ? "Account created" : `Message ${index + 1}`, date: "2024-07-02T12:00:00Z" }));
    render(<History timeline={timeline} />);
    const history = within(screen.getByRole("region", { name: "Customer activity history" }));
    expect(history.getByText("Account created")).toBeInTheDocument();
    expect(history.getByText("Message 45")).toBeInTheDocument();
    show("Account activity");
    expect(history.getByText("Account created")).toBeInTheDocument();
    expect(history.queryByText("Message 1")).not.toBeInTheDocument();
    show("All");
    expect(history.getByText("Message 45")).toBeInTheDocument();
  });

  it("combines full-description search with activity category and can clear both", () => {
    render(<History timeline={[
      { type: "sms", title: "Customer message", description: "Please close the side gate", date: "2024-07-02" },
      { type: "interaction", title: "Internal note", description: "Side gate latch repaired", date: "2024-07-02" },
      { type: "service", title: "Application completed", description: "Front lawn", date: "2024-07-02" },
    ]} />);
    const history = within(screen.getByRole("region", { name: "Customer activity history" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search activity" }), { target: { value: "GATE side" } });
    expect(history.getAllByRole("group")).toHaveLength(2);
    show("Texts");
    expect(history.getByText("Customer message")).toBeInTheDocument();
    expect(history.queryByText("Internal note")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search activity" }), { target: { value: "missing" } });
    expect(screen.getByText("No matching activity.")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search activity" }), { target: { value: "" } });
    show("All");
    expect(history.getByText("Application completed")).toBeInTheDocument();
  });

  it("renders server search matches even when formatting changes the searchable text", () => {
    render(<Customer360Activity timeline={[{ id: "payment-a", type: "payment", title: "Payment: $1,250.00", date: "2024-07-02" }]} filter="payment" onFilter={vi.fn()} search="1250.00" onSearch={vi.fn()} error={false} />);
    expect(screen.getByText("Payment: $1,250.00")).toBeInTheDocument();
    expect(screen.queryByText("No matching activity.")).not.toBeInTheDocument();
  });

  it("uses Eastern dates for instants and preserves the calendar date of services", () => {
    render(<History timeline={[
      { type: "sms", title: "Evening text", date: "2024-07-02T01:00:00Z" },
      { type: "scheduled_service", title: "Scheduled application", date: "2024-07-02T00:00:00Z" },
    ]} />);
    expect(screen.getByText("Evening text").closest("summary")).toHaveTextContent("Jul 1, 2024");
    expect(screen.getByText("Scheduled application").closest("summary")).toHaveTextContent("Jul 2, 2024");
  });

  it("opens an estimate on the technician's own page, links no invoice, and names no office filter", () => {
    const timeline = [
      { id: "e", type: "estimate", title: "Estimate sent", metadata: { estimateId: "est-9" } },
      { id: "i", type: "invoice", title: "Invoice 7 sent", metadata: { invoiceId: "inv-7" } },
    ];
    const links = () => screen.getAllByRole("link", { hidden: true }).map((link) => link.getAttribute("href"));
    const show360 = (isAdmin) => <Customer360Activity technician={!isAdmin} timeline={timeline} filter="all" onFilter={vi.fn()} error={false} />;
    const { rerender } = render(show360(false));
    expect(links()).toEqual(["/admin/walkup-estimate/estimate-est-9"]);
    expect(screen.queryByRole("button", { name: "Account activity" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Emails" })).toBeInTheDocument();
    rerender(show360(true));
    expect(links()).toEqual(["/admin/estimates?estimateId=est-9", "/admin/invoices?invoice=inv-7"]);
    expect(screen.getByRole("button", { name: "Account activity" })).toBeInTheDocument();
  });

  it("says an empty history once, and draws the bottom row only when there is more to load", () => {
    const onLoadOlder = vi.fn();
    const show = (props) => <Customer360Activity timeline={[]} filter="all" onFilter={vi.fn()} error={false} onLoadOlder={onLoadOlder} {...props} />;
    const { container, rerender } = render(show());
    expect(screen.getByText("No activity")).toBeInTheDocument();
    expect(container.querySelector(".c360-activity-footer")).toBeNull();
    rerender(show({ timeline: [{ id: "n", type: "interaction", title: "Note added" }], hasMore: true }));
    fireEvent.click(screen.getByRole("button", { name: "Load older activity" }));
    expect(onLoadOlder).toHaveBeenCalledOnce();
    expect(screen.queryByText(/loaded/)).not.toBeInTheDocument();
  });

  it("shows a retryable history failure without presenting it as an empty account", () => {
    const onRetry = vi.fn();
    render(<Customer360Activity timeline={[]} filter="all" onFilter={vi.fn()} error retrying={false} onRetry={onRetry} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load customer history");
    expect(screen.queryByText("No activity")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry customer history" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});
