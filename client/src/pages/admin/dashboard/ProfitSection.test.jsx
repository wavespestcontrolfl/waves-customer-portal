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

// Owner 2026-12-21: no tech leaderboard until the 3rd technician is hired (the owner is tech 1).
it("hides the tech leaderboard until 3 technicians can be sent on visits", () => {
  for (const activeTechs of [null, 1, 2]) {
    mount(activeTechs);
    expect(screen.queryByText("Tech leaderboard")).not.toBeInTheDocument();
    cleanup();
  }
  mount(3);
  expect(screen.getByText("Tech leaderboard")).toBeInTheDocument();
});

it("keeps the leaderboard off with 3 technicians when no visit is complete yet", () => {
  mount(3, { leaderboard: [] });
  expect(screen.queryByText("Tech leaderboard")).not.toBeInTheDocument();
});
