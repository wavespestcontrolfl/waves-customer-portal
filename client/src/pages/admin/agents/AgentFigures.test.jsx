// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AreaFigures, LaneFigures, MeasureFigures, ModelFigures } from "./AgentFigures";
import { WEEK } from "./usage";

afterEach(cleanup);

describe("Agents charts with nothing recorded", () => {
  const usage = { period: WEEK, unit: "day", buckets: ["2026-12-23", "2026-12-24"], rows: [] };
  const none = () => {};

  it("says so by area and by lane", () => {
    render(<AreaFigures usage={usage} areas={[]} areaOf={new Map()} costed onOpen={none} />);
    render(<LaneFigures usage={usage} lane={{ id: "a", area: "sms" }} areaOf={new Map()} costed />);
    expect(screen.getAllByText("No calls in 7 days.")).toHaveLength(2);
  });

  it("draws zeros, not an error, for measures and models", () => {
    render(<MeasureFigures usage={usage} pick={() => true} costed />);
    render(<ModelFigures usage={usage} pick={() => true} costed start="usd" catalog={{}} models={[]} laneName={String} onModel={none} onLane={none} />);
    expect(screen.getAllByText("$0.00")).toHaveLength(2);
  });
});
