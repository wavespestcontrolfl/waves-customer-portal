// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../../utils/admin-fetch", () => ({ adminFetch }));
import { AiAnswersExhibit, GoogleClicksExhibit, RankingsExhibit, VisitsExhibit, visitWindows } from "./SeoExhibits";

afterEach(() => {
  cleanup();
  adminFetch.mockReset();
});

const daily = (count, sessions = () => 10) => Array.from({ length: count }, (_, i) => ({
  date: new Date(Date.UTC(2026, 11, 23 - i, 12)).toISOString().slice(0, 10), sessions: sessions(i),
}));

it("compares two full windows and leaves today out", () => {
  const today = [{ date: "2026-12-24", sessions: 1 }];
  const windows = visitWindows([...today, ...daily(14, (i) => (i < 7 ? 20 : 10))], 7, "2026-12-24");
  expect(windows).toEqual({ now: 140, nowLabel: "Dec 17 to Dec 23", before: 70, beforeLabel: "Dec 10 to Dec 16" });
});

it("draws no comparison from missing or old days", () => {
  expect(visitWindows(daily(14).filter((_, i) => i !== 9), 7, "2026-12-24")).toBeNull();
  expect(visitWindows(daily(13), 7, "2026-12-24")).toBeNull();
  expect(visitWindows(daily(14), 7, "2026-12-30")).toBeNull();
  expect(visitWindows(undefined, 7, "2026-12-24")).toBeNull();
});

it("counts every keyword once, with an unranked one as not found", () => {
  render(<RankingsExhibit positions={[1, 3, 4, 10, 11, null]} up={0} down={0} />);
  expect(screen.getByText("of 6 searches are on the first page")).toBeInTheDocument();
  expect(screen.getAllByRole("listitem").map((part) => part.textContent)).toEqual(["Top 32", "4 to 102", "Below 101", "Not found1"]);
});

it("offers Retry when Google clicks do not load, then draws them", async () => {
  adminFetch.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce({
    weeks: [212, 250, 304].map((clicks, i) => ({ start: `2026-12-0${1 + i}`, end: `2026-12-0${7 + i}`, clicks })),
  });
  render(<GoogleClicksExhibit />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect(await screen.findByText("in the last 7 days, up 43% since Dec 7")).toBeInTheDocument();
  expect(screen.getAllByRole("listitem").map((week) => week.textContent)).toEqual(["212", "250", "304"]);
});

it("says so when website visits did not load, and stays out of the way when there is too little to compare", () => {
  const onRetry = vi.fn();
  const { container, rerender } = render(<VisitsExhibit windows={{ failed: true }} days={30} onRetry={onRetry} />);
  expect(screen.getByText("Website visits could not be loaded.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(onRetry).toHaveBeenCalledOnce();
  rerender(<VisitsExhibit windows={null} days={30} onRetry={onRetry} />);
  expect(container).toBeEmptyDOMElement();
});

it("leaves the AI answers chart out when no answer was read, since that is not a sure none", () => {
  const { container, rerender } = render(<AiAnswersExhibit total={18} withAIO={0} wavesCited={0} />);
  expect(container).toBeEmptyDOMElement();
  rerender(<AiAnswersExhibit total={18} withAIO={6} wavesCited={4} />);
  expect(screen.getByText("of 6 AI answers name Waves")).toBeInTheDocument();
});
