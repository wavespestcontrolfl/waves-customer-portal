// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../../utils/admin-fetch", () => ({ adminFetch }));
import { GoogleClicksExhibit, RankingsExhibit, VisitsExhibit, visitWindows } from "./SeoExhibits";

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
  expect(windows).toMatchObject({ start: "2026-12-17", end: "2026-12-23" });
  expect([windows.now.at(-1), windows.before.at(-1)]).toEqual([140, 70]);
});

it("draws no comparison from missing or old days", () => {
  expect(visitWindows(daily(14).filter((_, i) => i !== 9), 7, "2026-12-24")).toBeNull();
  expect(visitWindows(daily(13), 7, "2026-12-24")).toBeNull();
  expect(visitWindows(daily(14), 7, "2026-12-30")).toBeNull();
  expect(visitWindows(undefined, 7, "2026-12-24")).toBeNull();
});

it("counts every keyword once, with an unranked one as not found", () => {
  render(<RankingsExhibit positions={[1, 3, 4, 10, 11, null]} up={0} down={0} />);
  expect(screen.getByText("We are on Google’s first page for 4 of 6 searches")).toBeInTheDocument();
  expect(screen.getAllByRole("listitem").map((part) => part.textContent)).toEqual(["2Top 3", "2" + "4 to 10", "1Below 10", "1Not found"]);
});

it("offers Retry when Google clicks do not load, then draws them", async () => {
  adminFetch.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce({
    weeks: [212, 250, 304].map((clicks, i) => ({ start: `2026-12-0${1 + i}`, end: `2026-12-0${7 + i}`, clicks })),
  });
  render(<GoogleClicksExhibit />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Weekly clicks from Google are up 43% since Dec 1")).toBeInTheDocument();
  expect(screen.getByText("+43%")).toBeInTheDocument();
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
