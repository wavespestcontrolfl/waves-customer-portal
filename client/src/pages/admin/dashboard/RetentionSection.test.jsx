// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import RetentionSection from "./sections/RetentionSection";

beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const mount = (quality) => render(
  <MemoryRouter>
    <RetentionSection kpis={{ retention: { pct: 97, lost: 2 }, momentum: null, quality }} />
  </MemoryRouter>,
);

it("names the rating share for what it counts, never NPS, and shows nothing without a rating", () => {
  mount({ ratedHighPct: 92, csatResponses: 150 });
  expect(screen.getByText("Rated 8 to 10").parentElement).toHaveTextContent("92%of 150 ratings after a visit");
  expect(screen.queryByText(/NPS/)).not.toBeInTheDocument();
  cleanup();
  mount({ ratedHighPct: null, csatResponses: 0 });
  expect(screen.queryByText(/Rated 8 to 10/)).not.toBeInTheDocument();
});

it("keeps the reports opened when no visit is old enough for a re-service rate", () => {
  const show = (reportEngagement) => render(<MemoryRouter><RetentionSection kpis={{ retention: { pct: 97, lost: 2 }, momentum: null }} reportEngagement={reportEngagement} /></MemoryRouter>);
  const early = { pest: { visits: 0, reserviced: 0 }, lawn: { visits: 0, reserviced: 0 } };
  show({ total: { open_rate_pct: 64 }, reserviceWithin14Days: early });
  expect(screen.getByText("Reports opened").parentElement).toHaveTextContent("64%last 30 days");
  expect(screen.queryByText(/Re-services/)).not.toBeInTheDocument();
  cleanup();
  show({ total: { open_rate_pct: null }, reserviceWithin14Days: early });
  expect(screen.queryByText("Reports opened")).not.toBeInTheDocument();
  cleanup();
  show(null);
  expect(screen.getByText(/Re-services/)).toBeInTheDocument();
});

it("counts plan customers kept, and names the period it counts", () => {
  const show = (period, retention) => render(<MemoryRouter><RetentionSection kpis={{ periodLabel: period, retention, momentum: null }} /></MemoryRouter>);
  const tile = () => screen.getByText(/^(Plan customers kept|.*plan customers stayed.*)$/).closest("figure");
  show("This month", { pct: 95, lost: 2, of: 40 });
  expect(tile()).toHaveTextContent(/^95% of plan customers stayed, above your 85% goal2 of 40 leftThis month95%/);
  cleanup();
  show("Last 7 days", { pct: 97.5, lost: 1, of: 40 });
  expect(tile()).toHaveTextContent(/1 of 40 leftLast 7 days97.5%/);
  cleanup();
  show("This month", { pct: null, lost: null, of: null });
  expect(tile()).toHaveTextContent(/^Plan customers kept—$/);
});

it("says once that some numbers could not be read, and not while one is still loading", () => {
  const kpis = { retention: { pct: 95, lost: 2, of: 40 }, momentum: { mrr: { new: 1, churned: 0, net: 1 }, customers: { new: 1, lost: 0, net: 1 } } };
  const show = (props) => render(<MemoryRouter><RetentionSection kpis={kpis} {...props} /></MemoryRouter>);
  const line = "Some retention numbers could not be loaded.";
  show({ pending: { reportEngagement: true } });
  expect(screen.queryByText(line)).not.toBeInTheDocument();
  cleanup();
  show({});
  expect(screen.getByText(line).closest("[role=alert]")).toBeInTheDocument();
  expect(screen.getByText("Re-services within 14 days").closest("figure")).toHaveTextContent(/^Re-services within 14 days—$/);
  cleanup();
  show({ reportEngagement: { total: { open_rate_pct: 64 }, reserviceWithin14Days: { pest: { visits: 30, reserviced: 1 }, lawn: { visits: 10, reserviced: 1 } } } });
  expect(screen.queryByText(line)).not.toBeInTheDocument();
  expect(screen.getByText("Re-services, last 30 days · 64% of reports opened")).toBeInTheDocument();
});
