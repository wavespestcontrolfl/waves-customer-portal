// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RevenueByCity } from "./charts";

describe("Period-driven dashboard chart states", () => {
  afterEach(cleanup);

  it("uses period-neutral empty copy for RevenueByCity", () => {
    render(<RevenueByCity cities={[]} />);
    expect(screen.getByText("No completed-service revenue this period")).toBeInTheDocument();
  });
});
