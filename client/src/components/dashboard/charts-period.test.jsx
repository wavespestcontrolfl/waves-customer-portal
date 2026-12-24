// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RevenueByCity, ServiceMixBars } from "./charts";

describe("Period-driven dashboard chart states", () => {
  afterEach(cleanup);

  it("uses period-neutral empty copy for RevenueByCity", () => {
    render(<RevenueByCity cities={[]} />);
    expect(screen.getByText("No completed-service revenue this period")).toBeInTheDocument();
  });

  it("the service mix names each service with its count and share", () => {
    render(<ServiceMixBars mix={[{ category: "Pest", service_count: 30, pct_of_total: 75 }, { category: "Lawn", service_count: 10, pct_of_total: 25 }]} />);
    expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(["Pest30 · 75%", "Lawn10 · 25%"]);
  });
});
