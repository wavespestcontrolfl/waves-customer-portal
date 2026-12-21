// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import EbitdaBridgeCard from "./EbitdaBridgeCard";

afterEach(cleanup);
const bridge = {
  revenue: 100,
  cogsDetail: null,
  overheadBasis: "entered",
  overheadEntered: true,
  overheadEnteredAt: "2026-10-01T02:30:00.000Z",
  rows: [
    { key: "revenue", label: "Revenue", amount: 100 },
    { key: "cogs", label: "Cost of service", amount: 0 },
    { key: "ebitda", label: "EBITDA", amount: 100, marginPct: 100 },
  ],
};

describe("EbitdaBridgeCard", () => {
  it("shows its totals before the month has any cost part, and the Eastern day the costs were entered", () => {
    render(<MemoryRouter><EbitdaBridgeCard bridge={bridge} /></MemoryRouter>);
    expect(screen.getByText("Cost of service")).toBeInTheDocument();
    expect(screen.getByText("Operating costs entered Sep 30, 2026.")).toBeInTheDocument();
  });
});
