// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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

async function renderDashboard({ rankings = [], summary = {}, ai = { withSources: 0 } } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => reply(String(url).includes("/rankings") ? { summary, rankings } : ai)),
  );
  render(<SEODashboardPage />);
  await screen.findByRole("heading", { name: "Rankings" });
}

const keywordRows = () => within(screen.getByRole("list", { name: "Keywords" })).getAllByRole("listitem");
const rowFor = (keyword) => screen.getByText(keyword).closest("li");

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "fixture-token" });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("reads only the two answers it shows, once each", async () => {
  await renderDashboard();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/admin/seo/rankings?days=7", "/api/admin/seo/ai-overview"]);
});

it("splits the tracked keywords by where they stand and dates the check", async () => {
  await renderDashboard({
    summary: { total: 6, checked: 5, onPageOne: 2, inMapPack: 1, improving: 1, declining: 2 },
    rankings: [
      kw("top keyword", "improving", { currentPosition: 2, previousPosition: 5, delta: 3, serpFeatures: { ai_overview: true } }),
      kw("slipping keyword", "declining", { currentPosition: 9, previousPosition: 6, delta: -3, serpFeatures: { ai_overview: true } }),
      kw("gone keyword", "lost", { previousPosition: 8, serpFeatures: { ai_overview: false } }),
      kw("map keyword", "unranked", { mapPackPosition: 3 }),
      kw("absent keyword", "unranked"),
      kw("unchecked keyword", "unchecked", { checkedOn: null }),
    ],
  });
  const card = screen.getByRole("heading", { name: "Rankings" }).closest('[data-qa="seo-rankings-card"]');
  expect(card).toHaveTextContent("Checked Dec 20");
  const split = within(card).getAllByRole("listitem").map((item) => item.textContent.trim());
  expect(split).toEqual(["Page one 2", "Not on page one 3", "Not checked 1"]);
  const figures = within(card).getAllByRole("term").map((term) => `${term.textContent} ${term.nextSibling.textContent}`);
  expect(figures).toEqual(["Top three 1", "Map pack 1", "With AI Overview 2", "Up 1", "Down 2"]);
});

it("leaves Up and Down out when nothing moved", async () => {
  await renderDashboard({
    summary: { total: 1, checked: 1, onPageOne: 1 },
    rankings: [kw("steady keyword", "stable", { currentPosition: 4, previousPosition: 4, delta: 0 })],
  });
  expect(screen.queryByText("Up")).not.toBeInTheDocument();
  expect(screen.queryByText("Down")).not.toBeInTheDocument();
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
  expect(rowFor("drop keyword")).toHaveTextContent("Bradenton · Cited in AI Overview");
  expect(rowFor("gain keyword")).toHaveTextContent("#3Up 7");
  expect(rowFor("gain keyword")).not.toHaveTextContent("Cited in AI Overview");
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
  expect(box).not.toHaveAttribute("placeholder");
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

it("shows who the AI Overview cites only when its sources were read", async () => {
  await renderDashboard({
    summary: { total: 1, checked: 1, onPageOne: 0 },
    rankings: [kw("termite control venice", "unranked")],
    ai: { withAIO: 12, withSources: 0, wavesCited: 0, citationCounts: {}, quickWins: [] },
  });
  expect(screen.queryByRole("heading", { name: "AI Overview sources" })).not.toBeInTheDocument();
  cleanup();

  await renderDashboard({
    summary: { total: 1, checked: 1, onPageOne: 0 },
    rankings: [kw("termite control venice", "unranked")],
    ai: {
      withSources: 2,
      wavesCited: 1,
      citationCounts: { "orkin.com": 2, "wavespestcontrol.com": 1 },
      quickWins: [{ keyword: "termite control venice", city: "Venice", sources: [{ domain: "orkin.com" }] }],
    },
  });
  const card = screen.getByRole("heading", { name: "AI Overview sources" }).closest('[data-qa="seo-ai-sources-card"]');
  expect(card).toHaveTextContent("Waves cited 1");
  expect(card).toHaveTextContent("Others only 1");
  const sites = within(card).getByRole("list", { name: "Sites cited in AI Overviews" });
  expect(within(sites).getAllByRole("listitem")).toHaveLength(1);
  expect(sites).toHaveTextContent("orkin.com");
  // The keyword names its town, so the town is not repeated under it.
  expect(within(card).getByRole("list", { name: "Waves not cited" })).toHaveTextContent("termite control veniceCited: orkin.com");
});

it("shows only the title when no keyword is tracked", async () => {
  await renderDashboard({ summary: { total: 0 }, rankings: [] });
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  expect(screen.queryByText("Page one")).not.toBeInTheDocument();
  expect(screen.queryByText(/No .* yet/i)).not.toBeInTheDocument();
});
