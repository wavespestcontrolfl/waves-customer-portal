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
  expect(screen.getByText("of 20 booked became customers, 6 still open")).toBeInTheDocument();
  const rows = screen.getByText("Booked").closest("ul");
  expect(within(rows).getAllByRole("listitem").map((row) => row.textContent)).toEqual([
    "Booked20", "Showed16", "Won8, 50% of showed", "No-show2", "Lost1", "Still open6", "No result3",
  ]);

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

  // By-technician and by-source bars with their own close rates.
  expect(screen.getByText("Adam")).toBeInTheDocument();
  expect(screen.getByText("Jordan")).toBeInTheDocument();
  expect(screen.getByText("Google Ads")).toBeInTheDocument();
  expect(screen.getByText("Referral")).toBeInTheDocument();
  expect(screen.getAllByText("5 of 10, 50.0%")).toHaveLength(2);
  expect(screen.getAllByText("3 of 6, 50.0%")).toHaveLength(2);
});

it("shows a sparse-data empty state instead of zero-filled cards when nothing is booked", async () => {
  render(<ConsultationStatsPanel stats={emptyStats} />);
  expect(
    await screen.findByText(/No Waves Assessment visits in the last 90 days/),
  ).toBeInTheDocument();
  // The metric-grid-only elements must not render in the empty state.
  expect(screen.queryByText("Close rate by technician")).not.toBeInTheDocument();
});

it("guards divide-by-zero when booked visits exist but none have shown yet", async () => {
  const sparse = { ...emptyStats, booked: 3, by_technician: [], by_source: [] };
  render(<ConsultationStatsPanel stats={sparse} />);
  expect(await screen.findByText("of 3 booked became customers")).toBeInTheDocument();
  // No close rate can be worked out, so none is shown.
  expect(screen.queryByText(/% of showed/)).not.toBeInTheDocument();
  expect(screen.queryByText(/NaN|Infinity/)).not.toBeInTheDocument();
});
