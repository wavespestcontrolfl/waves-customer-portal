// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The Google clicks chart loads itself through the shared helper; these tests
// answer it with no weeks unless they say otherwise, so it draws nothing.
const { clicksFetch } = vi.hoisted(() => ({ clicksFetch: vi.fn() }));
vi.mock("../../utils/admin-fetch", () => ({ adminFetch: clicksFetch }));
import SEODashboardPage from "./SEODashboardPage";

const reply = (data) => ({
  ok: true,
  status: 200,
  statusText: "OK",
  json: async () => data,
});

const kw = (keyword, movement, extra = {}) => ({
  id: keyword, keyword, primary_city: "Bradenton", service_category: "pest_control", movement,
  currentPosition: null, previousPosition: null, mapPackPosition: null, delta: null, checkedOn: "2026-12-20", ...extra,
});

async function renderDashboard({ rankings = [], summary = {}, ai = { total: 0 } } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => reply(String(url).includes("/rankings") ? { summary, rankings } : ai)),
  );
  render(<SEODashboardPage />);
  await waitFor(() => expect(screen.queryByText("Loading.")).not.toBeInTheDocument());
}

// A chart's bars, each as its label followed by its number. `line` is the sentence under the chart's big number.
const chartParts = (line) => within(screen.getByText(line).closest("figure")).getAllByRole("listitem")
  .map((item) => item.textContent);
const figures = () => screen.getAllByRole("term").map((term) => `${term.textContent} ${term.nextSibling.textContent}`);

const keywordRows = () => within(screen.getByRole("list", { name: "Keywords" })).getAllByRole("listitem");
const rowFor = (keyword) => screen.getByText(keyword).closest("li");

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "fixture-token" });
  clicksFetch.mockResolvedValue({ weeks: [] });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clicksFetch.mockReset();
});

it("reads its two answers once each and lets the clicks chart read its own", async () => {
  await renderDashboard();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/admin/seo/rankings?days=7", "/api/admin/seo/ai-overview"]);
  // The chart asks just after "Loading." leaves.
  await waitFor(() => expect(clicksFetch.mock.calls).toEqual([["/admin/seo/weekly-clicks"]]));
});

it("draws the rankings chart from the keywords that were checked", async () => {
  await renderDashboard({
    summary: { total: 6, checked: 5, onPageOne: 2, inMapPack: 1, improving: 1, declining: 2 },
    rankings: [
      kw("top keyword", "improving", { currentPosition: 2, previousPosition: 5, delta: 3 }),
      kw("slipping keyword", "declining", { currentPosition: 9, previousPosition: 6, delta: -3 }),
      kw("gone keyword", "lost", { previousPosition: 8 }),
      kw("map keyword", "unranked", { mapPackPosition: 3 }),
      kw("absent keyword", "unranked"),
      kw("unchecked keyword", "unchecked", { checkedOn: null }),
    ],
  });
  // Five were checked: the one that was not is not drawn as "not found".
  expect(chartParts("2 of 5 searches are on page one")).toEqual(["Top 31", "4 to 101", "Below 100", "Not found3"]);
  expect(figures()).toEqual(["Map pack 1", "Not checked 1", "Checked Dec 20"]);
});

it("leaves Not checked out when every keyword was checked", async () => {
  await renderDashboard({
    summary: { total: 1, checked: 1, onPageOne: 1 },
    rankings: [kw("steady keyword", "stable", { currentPosition: 4, previousPosition: 4, delta: 0 })],
  });
  expect(figures()).toEqual(["Map pack 0", "Checked Dec 20"]);
});

it("draws Google clicks once three full weeks are there", async () => {
  clicksFetch.mockResolvedValue({
    weeks: [212, 250, 304].map((clicks, i) => ({ start: `2026-12-0${1 + i}`, end: `2026-12-0${7 + i}`, clicks })),
  });
  await renderDashboard();
  expect(await screen.findByText("Google clicks are up 43%")).toBeInTheDocument();
});

it("lists what changed first and says each keyword's standing in words", async () => {
  await renderDashboard({
    summary: { total: 5, checked: 4, onPageOne: 2 },
    rankings: [
      kw("unchecked keyword", "unchecked", { checkedOn: null }),
      kw("gain keyword", "improving", { currentPosition: 3, previousPosition: 10, delta: 7 }),
      kw("map keyword", "unranked", { mapPackPosition: 2, primary_city: "Venice" }),
      kw("drop keyword", "declining", { currentPosition: 10, previousPosition: 3, delta: -7, aiOverviewCited: true }),
      kw("gone keyword", "lost", { previousPosition: 9 }),
    ],
  });
  expect(keywordRows().map((row) => row.querySelector("div > div").textContent)).toEqual([
    "gone keyword", "drop keyword", "gain keyword", "map keyword", "unchecked keyword",
  ]);
  expect(rowFor("gone keyword")).toHaveTextContent("Not on page oneWas #9");
  expect(rowFor("drop keyword")).toHaveTextContent("#10Down 7");
  expect(rowFor("drop keyword")).toHaveTextContent("Bradenton · Named in the AI answer");
  expect(rowFor("gain keyword")).toHaveTextContent("#3Up 7");
  expect(rowFor("gain keyword")).not.toHaveTextContent("Named in the AI answer");
  expect(rowFor("map keyword")).toHaveTextContent("Venice · Map pack #2");
  expect(rowFor("map keyword")).toHaveTextContent("Not on page one");
  expect(rowFor("unchecked keyword")).toHaveTextContent("Not checked");
});

it("finds keywords by city or service from one blank search box", async () => {
  await renderDashboard({
    summary: { total: 3, checked: 3, onPageOne: 3 },
    rankings: [
      kw("ants near me", "single", { currentPosition: 4, service_category: "pest_control" }),
      kw("St Augustine fertilizer", "single", { currentPosition: 6, service_category: "lawn_care", primary_city: "Sarasota" }),
      kw("shrub care", "single", { currentPosition: 8, service_category: "tree_and_shrub_care", primary_city: "Sarasota" }),
    ],
  });
  const box = screen.getByRole("searchbox", { name: "Search keywords" });
  expect(box).toHaveValue("");
  expect(box).toHaveAttribute("placeholder", "Search");
  expect(screen.queryByRole("button", { name: "Pest Control" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Sarasota" })).not.toBeInTheDocument();

  fireEvent.change(box, { target: { value: "lawn care" } });
  expect(keywordRows()).toHaveLength(1);
  expect(screen.getByText("St Augustine fertilizer")).toBeInTheDocument();

  fireEvent.change(box, { target: { value: "sarasota" } });
  expect(keywordRows()).toHaveLength(2);
  expect(screen.queryByText("ants near me")).not.toBeInTheDocument();

  // A search with no matches says so; the list itself never claims to be empty.
  expect(screen.queryByText("No matching keywords.")).not.toBeInTheDocument();
  fireEvent.change(box, { target: { value: "termite" } });
  expect(screen.getByRole("status")).toHaveTextContent("No matching keywords.");

  fireEvent.change(box, { target: { value: "" } });
  expect(keywordRows()).toHaveLength(3);
});

it("shows twenty keywords and loads the rest with Load", async () => {
  const rankings = Array.from({ length: 45 }, (_, i) => kw(`keyword ${String(i + 1).padStart(2, "0")}`, "single", { currentPosition: i + 1 }));
  await renderDashboard({ summary: { total: 45, checked: 45, onPageOne: 45 }, rankings });
  expect(keywordRows()).toHaveLength(20);

  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  expect(keywordRows()).toHaveLength(40);
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  expect(keywordRows()).toHaveLength(45);
  expect(screen.queryByRole("button", { name: "Load" })).not.toBeInTheDocument();

  // A new search starts from the first twenty again.
  fireEvent.change(screen.getByRole("searchbox", { name: "Search keywords" }), { target: { value: "keyword" } });
  expect(keywordRows()).toHaveLength(20);
});

it("draws an AI answer nobody read the sources of as an answer, never as one that leaves us out", async () => {
  await renderDashboard({
    summary: { total: 1, checked: 1, onPageOne: 0 },
    rankings: [kw("termite control venice", "unranked")],
    ai: { total: 12, checked: 12, withAIO: 10, withSources: 0, wavesCited: 0, quickWins: [] },
  });
  expect(chartParts("10 of 12 searches show an AI answer")).toEqual(["AI answer10", "No AI answer2"]);
  expect(screen.queryByText("Leaves us out")).not.toBeInTheDocument();
  expect(screen.queryByText("Names Waves")).not.toBeInTheDocument();
});

it("says who is named instead of Waves where the sources were read", async () => {
  await renderDashboard({
    summary: { total: 1, checked: 1, onPageOne: 0 },
    rankings: [kw("termite control venice", "unranked")],
    ai: {
      total: 12, checked: 11, withAIO: 10, withSources: 4, wavesCited: 1,
      quickWins: [{ keyword: "termite control venice", city: "Venice", sources: [{ domain: "orkin.com" }] }],
    },
  });
  expect(chartParts("3 of 4 AI answers leave us out")).toEqual([
    "Names Waves1", "Leaves us out3", "Not read6", "No AI answer1", "Not checked1",
  ]);
  const card = screen.getByRole("heading", { name: "Leaves us out" }).closest('[data-qa="seo-left-out"]');
  // The keyword names its town, so the town is not repeated under it.
  expect(within(card).getByRole("list", { name: "Leaves us out" })).toHaveTextContent("termite control veniceNames orkin.com");
});

it("draws nothing when no keyword is tracked", async () => {
  await renderDashboard({ summary: { total: 0 }, rankings: [] });
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  expect(screen.queryByRole("figure")).not.toBeInTheDocument();
  expect(screen.queryByText(/No .* yet/i)).not.toBeInTheDocument();
});
