// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/adminFetch", () => ({ adminFetch }));

import AssociationProspectsPage from "./AssociationProspectsPage";

const READ = "2027-01-04T15:36:00.000Z";
const oaks = { id: "1", kind: "hoa", name: "SAMPLE OAKS HOA INC", county: "Manatee", city: null, homes: null, careOf: null, mailAddress: "100 SAMPLE PKWY" };
const manager = { key: "100 SAMPLE|34202", name: "SAMPLE MANAGEMENT", address: "100 SAMPLE PKWY", associations: 1200, homes: 5400 };
const answer = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });
let replies;

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  replies = {
    "view=managers&q=": answer({ view: "managers", pageSize: 50, readAt: READ, total: 300, rows: [manager] }),
    "view=communities&q=": answer({ view: "communities", pageSize: 50, readAt: READ, total: 1, rows: [oaks] }),
    "/managed": answer({ rows: [oaks] }),
  };
  adminFetch.mockReset().mockImplementation(async (url) => {
    const found = Object.keys(replies).sort((a, b) => b.length - a.length).find((part) => url.includes(part));
    return replies[found];
  });
});
afterEach(cleanup);

it("lists managers and opens one on its communities", async () => {
  render(<AssociationProspectsPage view="managers" />);
  expect(await screen.findByText("1–50 of 300 managers, read Jan 4")).toBeInTheDocument();
  expect(screen.getByText("1,200")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "SAMPLE MANAGEMENT" }));
  const inside = await screen.findByRole("table", { name: "Communities of SAMPLE MANAGEMENT" });
  expect(within(inside).getByText("SAMPLE OAKS HOA INC")).toBeInTheDocument();
  expect(adminFetch).toHaveBeenCalledWith("/admin/prospects/associations/managed?manager=100%20SAMPLE%7C34202");
});

it("lists communities, and says what is not known", async () => {
  render(<AssociationProspectsPage view="communities" />);
  expect(await screen.findByText("1–1 of 1 communities, read Jan 4")).toBeInTheDocument();
  expect(screen.getByText("Manatee County")).toBeInTheDocument();
  expect(screen.getByText("Unknown")).toBeInTheDocument();
});

it("searches on the server once the typing pauses", async () => {
  replies["view=communities&q=palm"] = answer({ view: "communities", pageSize: 50, readAt: READ, total: 0, rows: [] });
  render(<AssociationProspectsPage view="communities" />);
  await screen.findByText("SAMPLE OAKS HOA INC");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "palm" } });
  expect(await screen.findByText("Nothing matches “palm”")).toBeInTheDocument();
});

it("turns the page, and new words go back to page 1", async () => {
  render(<AssociationProspectsPage view="managers" />);
  fireEvent.click(await screen.findByRole("button", { name: "Next page" }));
  await waitFor(() => expect(adminFetch).toHaveBeenLastCalledWith("/admin/prospects/associations?view=managers&q=&page=2"));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "oak" } });
  await waitFor(() => expect(adminFetch).toHaveBeenLastCalledWith("/admin/prospects/associations?view=managers&q=oak&page=1"));
});

it("goes back to page 1 when the list got shorter than the page asked for", async () => {
  replies["view=managers&q=&page=2"] = answer({ view: "managers", pageSize: 50, readAt: READ, total: 0, rows: [] });
  render(<AssociationProspectsPage view="managers" />);
  fireEvent.click(await screen.findByRole("button", { name: "Next page" }));
  await waitFor(() => expect(adminFetch).toHaveBeenCalledWith("/admin/prospects/associations?view=managers&q=&page=2"));
  expect(await screen.findByText("1–50 of 300 managers, read Jan 4")).toBeInTheDocument();
  expect(screen.getByText("SAMPLE MANAGEMENT")).toBeInTheDocument();
});

it("never shows an unread or failed list as an empty one", async () => {
  replies["view=managers&q="] = answer({ view: "managers", readAt: null, total: 0, rows: [] });
  const { unmount } = render(<AssociationProspectsPage view="managers" />);
  expect(await screen.findByText("Public records not read yet")).toBeInTheDocument();
  unmount();
  window.localStorage.clear();
  window.sessionStorage.clear();
  replies["view=managers&q="] = answer({ error: "Could not load the associations." }, false);
  render(<AssociationProspectsPage view="managers" />);
  await waitFor(() => expect(screen.getByText(/Could not load the associations/)).toBeInTheDocument());
});
