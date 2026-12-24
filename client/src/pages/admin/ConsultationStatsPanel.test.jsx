// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import ConsultationStatsPanel from "./ConsultationStatsPanel";

afterEach(cleanup);

const fullStats = {
  booked: 20,
  showed: 16,
  won: 8,
  won_by_via: { estimate_accept: 5, office_booking: 3 },
  warm: 4,
  cold: 2,
  lost: 2,
  no_show: 2,
  lost_by_reason: { price: 1, no_show: 1 },
  by_technician: [
    { technician_id: "tech-1", name: "Adam", showed: 10, won: 5 },
    { technician_id: "tech-2", name: "Jordan", showed: 6, won: 3 },
  ],
  by_source: [
    { lead_source: "Google Ads", showed: 10, won: 5 },
    { lead_source: "Referral", showed: 6, won: 3 },
  ],
  median_days_to_close: 4.5,
};

const emptyStats = {
  booked: 0,
  showed: 0,
  won: 0,
  won_by_via: {},
  warm: 0,
  cold: 0,
  lost: 0,
  no_show: 0,
  lost_by_reason: {},
  by_technician: [],
  by_source: [],
  median_days_to_close: null,
};

it("renders counts and derived rates from the stats", async () => {
  render(<ConsultationStatsPanel stats={fullStats} />);
  // Booked / showed / won counts.
  expect(screen.getByText("8 of 20 booked consultations became customers, and 6 are still open")).toBeInTheDocument();
  // Each step takes its visits away, so the last one lands on the wins.
  const steps = screen.getByText("Booked").closest("ol");
  expect(within(steps).getAllByRole("listitem").map((step) => step.textContent)).toEqual([
    "Booked20", "No-show−2", "No result−2", "Showed16", "Lost−1", "Still open−6", "No result−1", "Won8",
  ]);
  // Close rate 8/16.
  expect(screen.getByText("50%")).toBeInTheDocument();

  // Still-open warm/cold.
  expect(screen.getByText("Warm").parentElement).toHaveTextContent("Warm4");
  expect(screen.getByText("Cold").parentElement).toHaveTextContent("Cold2");

  // Median days to close.
  expect(screen.getByText("4.5 days")).toBeInTheDocument();

  // Lost by reason + won by via labels.
  expect(screen.getByText("Price")).toBeInTheDocument();
  expect(screen.getAllByText("No-show")).toHaveLength(2);
  expect(screen.getByText("Accepted estimate")).toBeInTheDocument();
  expect(screen.getByText("Office booking")).toBeInTheDocument();

  // By-technician and by-source tables with their own close rates.
  expect(screen.getByText("Adam")).toBeInTheDocument();
  expect(screen.getByText("Jordan")).toBeInTheDocument();
  expect(screen.getByText("Google Ads")).toBeInTheDocument();
  expect(screen.getByText("Referral")).toBeInTheDocument();
  // 5/10 (Adam, Google Ads) and 3/6 (Jordan, Referral) each = 50.0%, four
  // table cells total.
  expect(screen.getAllByText("50.0%").length).toBe(4);
});

it("shows a sparse-data empty state instead of zero-filled cards when nothing is booked", async () => {
  render(<ConsultationStatsPanel stats={emptyStats} />);
  expect(
    await screen.findByText(/No Waves Assessment visits in the last 90 days/),
  ).toBeInTheDocument();
  // The metric-grid-only elements must not render in the empty state.
  expect(screen.queryByText("By technician")).not.toBeInTheDocument();
});

it("guards divide-by-zero when booked visits exist but none have shown yet", async () => {
  const sparse = { ...emptyStats, booked: 3, by_technician: [], by_source: [] };
  render(<ConsultationStatsPanel stats={sparse} />);
  expect(await screen.findByText("0 of 3 booked consultations became customers")).toBeInTheDocument();
  // No close rate can be worked out, so none is shown.
  expect(screen.queryByText("close")).not.toBeInTheDocument();
  expect(screen.queryByText(/NaN|Infinity/)).not.toBeInTheDocument();
});
