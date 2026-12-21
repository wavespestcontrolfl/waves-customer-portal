// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CompletionGauge, EstimateFunnel, RevenueByCity, ServiceMixBars } from "./charts";

describe("Period-driven dashboard chart states", () => {
  afterEach(cleanup);

  // The text of one funnel row, e.g. "Viewed28" + "86%" + "+4 other".
  const stage = (label) => screen.getByText(label).parentElement.textContent;

  it("shows other quotes accepted this period when nothing was sent in it", () => {
    render(
      <EstimateFunnel
        funnel={{ sent: 0, viewed: 0, accepted: 1, declined: 0, pending: 0 }}
        cohort={{ sent: 0, viewed: 0, accepted: 0, declined: 0 }}
      />,
    );
    expect(screen.queryByText(/No estimates sent this period/)).not.toBeInTheDocument();
    expect(stage("Accepted")).toBe("Accepted0+1 other");
  });

  it("renders EstimateFunnel empty state only when every stage is zero", () => {
    render(<EstimateFunnel funnel={{ sent: 0, viewed: 0, accepted: 0, declined: 0, pending: 0 }} />);
    expect(screen.getByText("No estimates sent this period")).toBeInTheDocument();
  });

  it("counts and percents describe the same quotes: the ones sent this period", () => {
    const { container } = render(
      <EstimateFunnel
        funnel={{ sent: 10, viewed: 12, accepted: 3, declined: 1, pending: 7 }}
        cohort={{ sent: 10, viewed: 8, accepted: 2, declined: 1 }}
      />,
    );
    expect(stage("Sent")).toBe("Sent10100%");
    expect(stage("Viewed")).toBe("Viewed880%+4 other");
    expect(stage("Accepted")).toBe("Accepted220%+1 other");
    expect(stage("Declined")).toBe("Declined110%");
    expect(stage("Pending")).toBe("Pending770%");
    // Each bar is that share of the quotes sent.
    expect([...container.querySelectorAll("[style*=width]")].map((bar) => bar.style.width))
      .toEqual(["100%", "80%", "20%", "10%", "70%"]);
  });

  it("the completion rows above the total add up to it; cancelled visits sit below", () => {
    render(<CompletionGauge total={10} completed={6} remaining={2} skipped={1} noShow={1} cancelled={3} />);
    expect([...screen.getByRole("list").children].map((row) => row.textContent)).toEqual([
      "Completed6", "Remaining2", "Skipped1", "No-show1", "Scheduled today10", "Cancelled3",
    ]);
    expect(screen.getByRole("img", { name: "60% of today's visits completed" })).toBeInTheDocument();
  });

  it("a day without visits has no completion rate, not 0%", () => {
    render(<CompletionGauge total={0} />);
    expect(screen.getByRole("img", { name: "No visits scheduled today" })).toHaveTextContent("—");
  });

  it("uses period-neutral empty copy for RevenueByCity", () => {
    render(<RevenueByCity cities={[]} />);
    expect(screen.getByText("No completed-service revenue this period")).toBeInTheDocument();
  });

  it("the service mix names each service with its count and share", () => {
    render(<ServiceMixBars mix={[{ category: "Pest", service_count: 30, pct_of_total: 75 }, { category: "Lawn", service_count: 10, pct_of_total: 25 }]} />);
    expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(["Pest30 · 75%", "Lawn10 · 25%"]);
  });
});
