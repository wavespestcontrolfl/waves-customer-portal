// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import BlogPage from "../BlogPage";

const audit = {
  total: 17, published: 11, drafts: 1, queued: 2, ideas: 3,
  recommendations: [
    { priority: "critical", title: "Overlapping posts", action: "Merge them" },
    { priority: "high", title: "Low scores", action: "Add links" },
    { priority: "medium", title: "No keyword", action: "Set one" },
  ],
  topicDistribution: { counts: { Termites: 4, Mosquitoes: 6 }, gaps: ["Bed Bugs: 0 posts"] },
  cityDistribution: { counts: { Venice: 1, Sarasota: 9, Parrish: 0 }, overrepresented: [{ city: "Sarasota" }] },
  duplicates: [{ post1: { title: "First guide", status: "published" }, post2: { title: "Second guide", status: "draft" }, matchType: "keyword" }],
  topPerformers: [{ score: 91, title: "Best guide" }],
};

const open = (response) => {
  vi.stubGlobal("fetch", vi.fn(async (url) =>
    String(url).endsWith("/blog/audit") ? response() : new Response(JSON.stringify({ byStatus: {} }))));
  render(<MemoryRouter initialEntries={["/admin/blog?tab=audit"]}><BlogPage /></MemoryRouter>);
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("shows every audit finding", async () => {
  open(() => new Response(JSON.stringify({ audit })));
  await screen.findByText("Overlapping posts");
  const text = document.body.textContent.replace(/\s+/g, " ");
  for (const part of [
    /17/, /11 published/, /1 drafts?/, /2 queued/, /3 ideas/,
    /critical/i, /high/i, /medium/i, /Merge them/, /Add links/, /Set one/,
    /Mosquitoes.*Termites/, /Termites.{0,3}4.{0,3}low/i, /Bed Bugs: 0 posts/,
    /Sarasota.*Venice.*Parrish/, /Sarasota.{0,3}9.{0,3}overweight/i, /Parrish.{0,3}0.{0,3}low/i,
    /First guide.*published/i, /Second guide.*draft/i, /keyword/, /91.*Best guide|Best guide.*91/,
  ]) expect(text).toMatch(part);
});

it("leaves out empty findings", async () => {
  open(() => new Response(JSON.stringify({ audit: { total: 0, published: 0, drafts: 0, queued: 0, ideas: 0 } })));
  await screen.findByText(/0 published/);
  expect(screen.queryByText(/Duplicates/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Top perform/i)).not.toBeInTheDocument();
});

it("says when the audit cannot load", async () => {
  open(() => new Response(JSON.stringify({ error: "Down" }), { status: 503 }));
  expect(await screen.findByText(/load (the )?audit/)).toBeInTheDocument();
});
