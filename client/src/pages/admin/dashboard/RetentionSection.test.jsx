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
  expect(screen.getByText("Reports Opened").parentElement).toHaveTextContent("64%last 30d");
  expect(screen.queryByText(/Re-Service/)).not.toBeInTheDocument();
  cleanup();
  show({ total: { open_rate_pct: null }, reserviceWithin14Days: early });
  expect(screen.queryByText("Reports Opened")).not.toBeInTheDocument();
  cleanup();
  show(null);
  expect(screen.getByText(/Re-Service/)).toBeInTheDocument();
});
