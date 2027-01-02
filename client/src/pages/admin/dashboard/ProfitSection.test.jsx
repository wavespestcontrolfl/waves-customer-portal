// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import ProfitSection from "./sections/ProfitSection";

beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const leaderboard = [
  { techId: "t1", name: "Sample Tech A", jobs: 4, revenue: 800, rpmh: 90, margin: 50, callbacks: 0, callbackRate: 0 },
  { techId: "t2", name: "Sample Tech B", jobs: 3, revenue: 600, rpmh: 80, margin: 45, callbacks: 0, callbackRate: 0 },
];
const mount = (activeTechs, extra = {}) => render(
  <MemoryRouter>
    <ProfitSection kpis={{ periodLabel: "Month to Date", financial: { activeTechs }, leaderboard, ...extra }} />
  </MemoryRouter>,
);

it("shows a loss before the month's first revenue, names the five biggest costs, and no card when nothing came in or went out", () => {
  const books = (amounts) => ({ revenue: 0, ebitda: -amounts.reduce((a, b) => a + b, 0), lines: amounts.map((amount, i) => ({ key: `k${i}`, label: `Cost ${i}`, amount })) });
  const show = (ebitda) => render(<MemoryRouter><ProfitSection kpis={{ financial: {} }} ebitda={ebitda} /></MemoryRouter>);
  show(books([100, 80, 60, 40, 20, 10, 5]));
  expect(screen.getByText("Costs are $315 more than revenue so far this month")).toBeInTheDocument();
  expect(screen.getByText("Other costs").closest("li")).toHaveTextContent("−$15");
  expect(screen.queryByText("Cost 5")).not.toBeInTheDocument();
  cleanup();
  show(books([]));
  expect(screen.queryByText(/EBITDA/)).not.toBeInTheDocument();
});

// Owner 2026-12-21: no tech leaderboard until the 3rd technician is hired (the owner is tech 1).
it("hides the tech leaderboard until 3 technicians can be sent on visits", () => {
  const board = /^Sample Tech A brings in the most, \$800$/;
  for (const activeTechs of [null, 1, 2]) {
    mount(activeTechs);
    expect(screen.queryByText(board)).not.toBeInTheDocument();
    cleanup();
  }
  mount(3);
  expect(screen.getByText(board)).toBeInTheDocument();
});

it("keeps the leaderboard off with 3 technicians when no visit is complete yet", () => {
  mount(3, { leaderboard: [] });
  expect(screen.queryByText(/^Tech leaderboard/)).not.toBeInTheDocument();
});

it("names the job-by-job margin apart from the books' gross margin", () => {
  mount(2, { financial: { activeTechs: 2, grossMarginWeighted: 61.6, jobsDone: 9 } });
  expect(screen.getByText("Job margin")).toBeInTheDocument();
  expect(screen.getByText("62%")).toBeInTheDocument();
  expect(screen.queryByText(/gross margin/i)).not.toBeInTheDocument();
});

it("shows the owner's own field hours with where they come from, and nothing when they are not known", () => {
  const tile = (ownerReliance) => render(<MemoryRouter><ProfitSection kpis={{ financial: {} }} opsMetrics={{ errors: {}, ownerReliance }} /></MemoryRouter>);
  tile({ ownerFieldHoursPerWeek: { last4Weeks: 21.54, sources: { last4Weeks: "stops_standard" } } });
  expect(screen.getByText("Your field hours").parentElement).toHaveTextContent("21.5ha week, last 4 weeks · estimated from stops");
  cleanup();
  tile(null);
  expect(screen.queryByText("Your field hours")).not.toBeInTheDocument();
});
