// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/adminFetch", () => ({ adminFetch }));
import BidSitesPage from "./BidSitesPage";

afterEach(cleanup);

const site = (over) => ({ key: over.name, covers: "", url: "https://site.example/join", logo: "/brands/x.png", signedUp: false, last: null, quiet: false, ...over });

it("lists the sites to sign up for first, then the signed-up ones with their last email", async () => {
  adminFetch.mockResolvedValue({ ok: true, json: async () => ({ sites: [
    site({ name: "Joined", signedUp: true, last: "2026-12-28T15:00:00Z" }),
    site({ name: "Silent", signedUp: true, last: "2026-09-14T15:00:00Z", quiet: true }),
    site({ name: "Missing", covers: "Sample County" }),
  ] }) });
  render(<BidSitesPage />);
  const link = await screen.findByRole("link", { name: "Sign up at Missing" });
  expect(link).toHaveAttribute("href", "https://site.example/join");
  expect(screen.getAllByRole("heading", { level: 2 }).map((node) => node.textContent)).toEqual(["Not signed up", "Signed up"]);
  const signedUp = screen.getByRole("heading", { name: "Signed up" }).parentElement;
  expect(within(signedUp).getByText("Last email Dec 28")).toBeInTheDocument();
  expect(within(signedUp).getByText("No email since Sep 14")).toBeInTheDocument();
  expect(within(signedUp).queryByRole("link")).toBeNull();
});
