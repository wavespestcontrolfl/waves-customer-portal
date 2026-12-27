// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AreaFigures, LaneFigures, MeasureFigures, ModelFigures } from "./AgentFigures";
import { WEEK } from "./usage";

afterEach(cleanup);

describe("Agents charts with little or nothing recorded", () => {
  const usage = { period: WEEK, unit: "day", buckets: ["2026-12-23", "2026-12-24"], rows: [] };
  const none = () => {};

  it("says so by area and by lane", () => {
    render(<AreaFigures usage={usage} areas={[]} areaOf={new Map()} costed onOpen={none} />);
    render(<LaneFigures usage={usage} lane={{ id: "a", area: "sms" }} areaOf={new Map()} costed />);
    expect(screen.getAllByText("No calls in the last 7 days.")).toHaveLength(2);
  });

  it("draws zeros, not an error, for measures and models", () => {
    render(<MeasureFigures usage={usage} pick={() => true} costed />);
    render(<ModelFigures usage={usage} pick={() => true} costed start="usd" catalog={{}} models={[]} laneName={String} onModel={none} onLane={none} />);
    expect(screen.getAllByRole("heading", { name: "$0.00 spent" })).toHaveLength(2);
  });

  it("dashes the way to today, which is still running", () => {
    const { container } = render(<MeasureFigures usage={usage} pick={() => true} costed />);
    expect(container.querySelector(".waves-line-open")).not.toBeNull();
  });

  it("still lists the models lanes are set to use, so each can be opened and moved", () => {
    const opened = [];
    render(<ModelFigures usage={usage} pick={() => true} costed={false} start="tokens" catalog={{ m1: { label: "Claude Opus 5" } }} models={[{ id: "m1", backupOnly: false }]} laneName={String} onModel={(id) => opened.push(id)} onLane={none} />);
    fireEvent.click(screen.getByRole("button", { name: /Claude Opus 5/ }));
    expect(opened).toEqual(["m1"]);
  });

  it("counts a lane whose calls all failed as one that uses the model", () => {
    const call = { model: "m1", t: "2026-12-24", calls: 4, errors: 0, usd: null, unpricedCalls: 0 };
    const rows = [{ ...call, lane: "Drafts", tokens: 9 }, { ...call, lane: "Triage", tokens: 0, errors: 4 }];
    render(<ModelFigures usage={{ ...usage, rows }} pick={() => true} costed={false} start="tokens" catalog={{}} models={[]} laneName={String} onModel={none} onLane={none} />);
    expect(screen.getByRole("heading", { name: "Drafts uses it most" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Triage/ })).toBeNull();
  });

  it("leaves cost out by area when no call has a price", () => {
    const rows = [{ lane: "a", model: "m1", t: "2026-12-24", calls: 4, errors: 0, tokens: 9, usd: null, unpricedCalls: 4 }];
    render(<AreaFigures usage={{ ...usage, rows }} areas={[{ key: "sms", label: "SMS" }]} areaOf={new Map([["a", "sms"]])} costed onOpen={none} />);
    expect(screen.getByText(/^Tokens by area/)).toBeInTheDocument();
    expect(screen.queryByText(/^Cost by area/)).toBeNull();
  });
});
