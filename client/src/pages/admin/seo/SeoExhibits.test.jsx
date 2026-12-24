// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../../utils/admin-fetch", () => ({ adminFetch }));
import { AiAnswersExhibit, GoogleCharts, RankingsExhibit, VisitsExhibit, useVisits, visitWindows } from "./SeoExhibits";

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

it("says above the slides when Google clicks do not load, then draws them last", async () => {
  adminFetch.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce({
    weeks: [212, 250, 304].map((clicks, i) => ({ start: `2026-12-0${1 + i}`, end: `2026-12-0${7 + i}`, clicks })),
  });
  render(<GoogleCharts positions={[1, null]} up={0} down={0} />);
  const retry = await screen.findByRole("button", { name: "Retry" });
  const slides = screen.getByRole("group", { name: "Google charts" });
  expect(slides).not.toContainElement(retry);
  fireEvent.click(retry);
  expect(await within(slides).findByText("in the week to Dec 9, up 43% since Dec 7")).toBeInTheDocument();
  expect(within(slides).getAllByRole("figure").map((chart) => within(chart).getAllByRole("listitem").length)).toEqual([4, 3]);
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

it("counts an AI answer nobody read as an answer, and a search nobody checked as not checked", () => {
  const rows = () => screen.getAllByRole("listitem").map((row) => row.textContent);
  const { container, rerender } = render(<AiAnswersExhibit total={18} checked={18} withAIO={0} withSources={0} wavesCited={0} />);
  expect(container).toBeEmptyDOMElement();
  // The weekly check looked at sixteen of the eighteen searches, saw twelve answers and read the sources of none.
  rerender(<AiAnswersExhibit total={18} checked={16} withAIO={12} withSources={0} wavesCited={0} />);
  expect(screen.getByText("of 16 searches show an AI answer")).toBeInTheDocument();
  // The two it never looked at are not counted with the four pages that showed no answer.
  expect(rows()).toEqual(["AI answer12", "No AI answer4", "Not checked2"]);
  // Six were read: four name Waves and two do not. The other six stay not read.
  rerender(<AiAnswersExhibit total={18} checked={16} withAIO={12} withSources={6} wavesCited={4} />);
  expect(screen.getByText("of 6 AI answers name Waves")).toBeInTheDocument();
  expect(rows()).toEqual(["Names Waves4", "Leaves us out2", "Not read6", "No AI answer4", "Not checked2"]);
  // Every search checked and every answer read: no empty "Not read" or "Not checked" bar.
  rerender(<AiAnswersExhibit total={18} checked={18} withAIO={12} withSources={12} wavesCited={4} />);
  expect(rows()).toEqual(["Names Waves4", "Leaves us out8", "No AI answer6"]);
});

it("drops visits that arrive for a period no longer picked", async () => {
  const answers = [];
  adminFetch.mockImplementation(() => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }));
  const recent = Array.from({ length: 16 }, (_, i) => ({ date: new Date(Date.now() - (i + 1) * 86_400_000).toISOString().slice(0, 10), sessions: 5 }));
  const { result, rerender } = renderHook(({ days }) => useVisits(days), { initialProps: { days: 30 } });
  const old = result.current[1]();
  const failing = result.current[1]();
  rerender({ days: 7 });
  const latest = result.current[1]();
  await act(async () => { answers[2].resolve({ daily: recent }); await latest; });
  expect(result.current[0]).toMatchObject({ now: 35 });
  await act(async () => { answers[0].resolve({ daily: [] }); answers[1].reject(new Error("late")); await Promise.all([old, failing]); });
  expect(result.current[0]).toMatchObject({ now: 35 });
});
