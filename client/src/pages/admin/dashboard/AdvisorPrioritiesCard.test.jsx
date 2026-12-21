// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AdvisorPrioritiesCard from "./AdvisorPrioritiesCard";

afterEach(cleanup);

const SAMPLE_DATA = {
  asOfDate: "2026-12-20",
  ppcSummary: { since: "2026-11-20", until: "2026-12-19", spend: 338.76, leads: 6, booked: 2, paidCustomers: 1, paid90: 250 },
  priorities: [
    {
      id: "tax:deadline:d-1",
      source: "tax",
      date: "2026-12-20",
      title: "Review FL DR-15 Sales Tax",
      why: "Due today (2026-12-20) · $312.40 due.",
      outcome: "Confirm filing and payment status.",
      link: "/admin/tax?tab=filings",
    },
    {
      id: "ppc:campaign:c-brand",
      source: "ppc",
      date: "2026-12-19",
      title: "Check Brand Search ($88.76, 2 leads, 0 booked)",
      why: "$88.76 spent, 2 leads, 0 booked, 0 paid (2026-11-20 to 2026-12-19).",
      outcome: "Check lead follow-up and booking tracking in PPC.",
      link: "/admin/ppc?tab=advisor",
    },
  ],
  deadlines: [
    {
      id: "d-2",
      title: "1040-ES Q4 2026",
      dueDate: "2027-01-15",
      possibleExtension: "2027-04-15",
      status: "upcoming",
      overdue: false,
      amountDue: 450.5,
      link: "/admin/tax?tab=filings",
    },
  ],
  health: [
    { source: "ppc", label: "PPC advisor", status: "ok", date: "2026-12-19", note: null, link: "/admin/ppc?tab=advisor" },
    { source: "seo", label: "SEO advisor", status: "stale", date: "2026-11-28", note: "SEO advisor is 22d old (weekly).", link: "/admin/seo?workspace=command&view=advisor" },
  ],
};

describe("AdvisorPrioritiesCard", () => {
  it("renders 30d paid funnel, priorities, non-duplicated upcoming filings, and weekly report links", () => {
    render(<AdvisorPrioritiesCard data={SAMPLE_DATA} feedLoaded pending={false} />);
    expect(screen.getByText("Advisor priorities")).toBeInTheDocument();
    expect(screen.getByText("As of Dec 20")).toBeInTheDocument();
    expect(screen.getByText(/Paid ads · 30 days \(Nov 20 to Dec 19\)/)).toBeInTheDocument();
    expect(screen.getByText(/\$338\.76 spent · 6 leads · 2 booked · 1 paid · \$250 collected/)).toBeInTheDocument();
    expect(screen.getByText("Review FL DR-15 Sales Tax")).toBeInTheDocument();
    expect(screen.getByText("Check Brand Search ($88.76, 2 leads, 0 booked)")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Tax" })).toHaveAttribute("href", "/admin/tax?tab=filings");
    expect(screen.getByRole("link", { name: "Open PPC" })).toHaveAttribute("href", "/admin/ppc?tab=advisor");
    expect(screen.getByText("Upcoming tax filings")).toBeInTheDocument();
    expect(screen.getByText(/Original deadline Jan 15.*Possible extension to Apr 15/)).toBeInTheDocument();
    expect(screen.getByText("Confirm extension")).toBeInTheDocument();
    expect(screen.getByText("1040-ES Q4 2026")).toBeInTheDocument();
    expect(screen.getByText(/\$450\.50/)).toBeInTheDocument();
    expect(screen.getByText("Weekly reports & sources")).toBeInTheDocument();
    expect(screen.queryByText("PPC advisor")).not.toBeInTheDocument();
    expect(screen.queryByText("ok")).not.toBeInTheDocument();
    expect(screen.getByText("SEO advisor")).toBeInTheDocument();
    expect(screen.getByText("stale")).toBeInTheDocument();
    expect(screen.getByText("Nov 28")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Check" })).toHaveAttribute("href", "/admin/seo?workspace=command&view=advisor");
  });

  it("lists no reports when every source is healthy and nothing needs action", () => {
    render(
      <AdvisorPrioritiesCard
        data={{
          asOfDate: "2026-12-20",
          priorities: [],
          deadlines: [],
          health: [{ source: "ppc", label: "PPC advisor", status: "ok", date: "2026-12-19", note: null, link: "/admin/ppc?tab=advisor" }],
        }}
        feedLoaded
        pending={false}
      />,
    );
    expect(screen.getByText("No advisor actions needed right now.")).toBeInTheDocument();
    expect(screen.queryByText("Weekly reports & sources")).not.toBeInTheDocument();
    expect(screen.queryByText("PPC advisor")).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("never implies all-clear when sources are degraded or unavailable and there are no actions", () => {
    render(
      <AdvisorPrioritiesCard
        data={{
          asOfDate: "2026-12-20",
          priorities: [],
          deadlines: [],
          health: [{ source: "ad_results", label: "Paid ad results", status: "unavailable", date: null, note: "30-day paid ad outcomes unavailable.", link: "/admin/ppc?tab=advisor" }],
        }}
        feedLoaded
        pending={false}
      />,
    );
    expect(screen.queryByText("No advisor actions needed right now.")).not.toBeInTheDocument();
    expect(screen.getByText("Some reports are incomplete. Check the sources below.")).toBeInTheDocument();
  });

  it("marks cached data as stale when refresh fails instead of showing it as fresh", () => {
    const onRetry = vi.fn();
    render(<AdvisorPrioritiesCard data={SAMPLE_DATA} feedLoaded error={new Error("timeout")} pending={false} onRetry={onRetry} />);
    expect(screen.getByText("Advisor priorities could not be refreshed. Showing the last saved figures.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("shows unavailable without injecting a retry button when optional payload is omitted on 200", () => {
    render(<AdvisorPrioritiesCard data={null} feedLoaded error={null} pending={false} onRetry={vi.fn()} />);
    expect(screen.getByText("Advisor priorities are unavailable.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });
});
