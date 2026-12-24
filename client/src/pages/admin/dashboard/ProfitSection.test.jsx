// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import ProfitSection from "./sections/ProfitSection";

beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const mount = (props) => render(<MemoryRouter><ProfitSection {...props} /></MemoryRouter>);

it("keeps revenue per route day, and says unavailable instead of a zero", () => {
  mount({ kpis: { financial: {} }, opsMetrics: { revenuePerRouteDay: { last12Months: { revenuePerRouteDay: 812 } } } });
  expect(screen.getByText("Revenue / Route Day").parentElement).toHaveTextContent("$812last 12 months");
  cleanup();
  mount({ kpis: { financial: {} }, opsMetrics: { errors: {} } });
  expect(screen.getByText("Revenue / Route Day").parentElement).toHaveTextContent("—unavailable");
});

it("names the job-by-job margin apart from the books' gross margin", () => {
  mount({ kpis: { financial: { grossMarginWeighted: 61.6, jobsDone: 9 } } });
  expect(screen.getByText("Job Margin")).toBeInTheDocument();
  expect(screen.getByText("62%")).toBeInTheDocument();
  expect(screen.getByText("Job margin by service line")).toBeInTheDocument();
  expect(screen.queryByText(/gross margin/i)).not.toBeInTheDocument();
});
