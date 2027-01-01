// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { rawAdminFetch, refresh } = vi.hoisted(() => ({
  rawAdminFetch: vi.fn(),
  refresh: { callback: null },
}));

vi.mock("../../lib/adminFetch", () => ({ adminFetch: rawAdminFetch }));
vi.mock("../../hooks/useVisiblePageRefresh", () => ({
  default: (callback) => {
    refresh.callback = callback;
  },
}));

import DuplicateCustomersPage from "./DuplicateCustomersPage";

function response(body, { ok = true, status = 200 } = {}) {
  return Promise.resolve({ ok, status, json: async () => body });
}

const duplicateGroups = {
  groups: [
    {
      phone10: "9415550100",
      winner: { id: "winner", first_name: "Kept", last_name: "Customer" },
      candidates: [
        {
          customer: { id: "duplicate", first_name: "Duplicate", last_name: "Customer" },
          tier: "red",
          reasons: ["name_conflict"],
        },
      ],
    },
  ],
};

beforeEach(() => {
  rawAdminFetch.mockReset();
  refresh.callback = null;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("keeps a mutation error while a later successful poll clears its read error", async () => {
  let failRead = false;
  rawAdminFetch.mockImplementation((path, options) => {
    if (options?.method === "POST") {
      return response({ error: "Synthetic action failure" }, { ok: false, status: 500 });
    }
    if (path === "/admin/customer-duplicates") {
      return failRead
        ? response({ error: "Synthetic read failure" }, { ok: false, status: 500 })
        : response(duplicateGroups);
    }
    if (path === "/admin/customer-duplicates/merges") {
      return response({ merges: [] });
    }
    throw new Error(`Unexpected request: ${path}`);
  });

  render(
    <MemoryRouter>
      <DuplicateCustomersPage />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Not a duplicate" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Not a duplicate" }));
  expect(await screen.findByText("Synthetic action failure")).toBeInTheDocument();

  failRead = true;
  await act(async () => refresh.callback());
  expect(screen.getByText("Synthetic read failure")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();

  failRead = false;
  await act(async () => refresh.callback());
  expect(screen.queryByText("Synthetic read failure")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(screen.getByText("Synthetic action failure")).toBeInTheDocument();
});


it("retains loaded merge history on a failed secondary poll and accepts a later empty journal", async () => {
  let journalMode = "loaded";
  rawAdminFetch.mockImplementation((path) => {
    if (path === "/admin/customer-duplicates") {
      return response(journalMode === "loaded" ? duplicateGroups : { groups: [] });
    }
    if (path === "/admin/customer-duplicates/merges") {
      if (journalMode === "failed") return Promise.reject(new Error("Journal unavailable"));
      return response({ merges: journalMode === "loaded" ? [{
        journalId: "journal-1", winnerId: "winner", winnerName: "Kept Customer",
        loserName: "Prior Customer", createdAt: "2026-09-24T12:00:00Z",
        performedBy: "Fixture operator", tier: "green", revertible: true,
      }] : [] });
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  render(<MemoryRouter><DuplicateCustomersPage /></MemoryRouter>);
  expect(await screen.findByRole("button", { name: "Undo merge" })).toBeInTheDocument();
  // The kept customer's name opens the record on its card and in the merge list: a 44 px phone tap target.
  const keptLinks = screen.getAllByRole("link", { name: "Kept Customer" });
  expect(keptLinks).toHaveLength(2);
  for (const link of keptLinks) expect(link).toHaveClass("inline-flex", "min-h-11");
  journalMode = "failed";
  await act(async () => refresh.callback());
  expect(screen.getByText("No duplicate customers pending review.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Undo merge" })).toBeInTheDocument();
  expect(screen.getByText("Prior Customer")).toBeInTheDocument();
  journalMode = "empty";
  await act(async () => refresh.callback());
  expect(screen.queryByRole("button", { name: "Undo merge" })).toBeNull();
});

it("does not say there are no duplicates when the list could not load", async () => {
  rawAdminFetch.mockImplementation(() => response({ error: "Synthetic read failure" }, { ok: false, status: 500 }));
  render(<MemoryRouter><DuplicateCustomersPage /></MemoryRouter>);
  expect(await screen.findByRole("alert")).toHaveTextContent("Synthetic read failure");
  expect(screen.queryByText("No duplicate customers pending review.")).not.toBeInTheDocument();
});

it("shows the stage and the match in plain words", async () => {
  const [group] = duplicateGroups.groups;
  const candidate = { ...group.candidates[0], tier: "green", reasons: [], customer: { id: "duplicate", first_name: "Duplicate", pipeline_stage: "active_customer" } };
  rawAdminFetch.mockImplementation((path) => response(path.endsWith("/merges") ? { merges: [] } : { groups: [{ ...group, candidates: [candidate] }] }));
  render(<MemoryRouter><DuplicateCustomersPage /></MemoryRouter>);
  expect(await screen.findByText("Clear match")).toBeInTheDocument();
  expect(screen.getByText(/^active customer · added/)).toBeInTheDocument();
});
