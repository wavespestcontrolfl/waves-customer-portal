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
    <RetentionSection kpis={{ retention: { pct: 97, lost: 2 }, momentum: null, quality }} reviewTrend={{ trend: [], total: 4, avgRating: 4.9 }} />
  </MemoryRouter>,
);

it("names the rating share for what it counts, never NPS, and shows nothing without a rating", () => {
  mount({ ratedHighPct: 92, csatResponses: 150 });
  expect(screen.getByText("Rated 8 to 10: 92% of 150")).toBeInTheDocument();
  expect(screen.queryByText(/NPS/)).not.toBeInTheDocument();
  cleanup();
  mount({ ratedHighPct: null, csatResponses: 0 });
  expect(screen.queryByText(/Rated 8 to 10/)).not.toBeInTheDocument();
});
