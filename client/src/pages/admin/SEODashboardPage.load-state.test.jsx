// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The Google clicks chart loads itself; here it has nothing to draw.
vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn(async () => ({ weeks: [] })) }));
import SEODashboardPage from "./SEODashboardPage";

const reply = (data, { ok = true, status = 200, statusText = "OK" } = {}) => ({
  ok,
  status,
  statusText,
  clone() {
    return this;
  },
  json: async () => data,
});

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "fixture-token" });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const rankings = (keyword) => ({
  summary: { total: 1, checked: 1, onPageOne: 1 },
  rankings: [{ id: keyword, keyword, primary_city: "Bradenton", currentPosition: 4, movement: "single", checkedOn: "2026-12-20" }],
});

it("shows a retryable error instead of an empty dashboard when a read fails", async () => {
  let calls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => {
      calls += 1;
      if (calls <= 2) {
        return reply(
          { error: "Search data is temporarily unavailable" },
          { ok: false, status: 503, statusText: "Unavailable" },
        );
      }
      return reply(String(url).includes("/rankings") ? rankings("pest control bradenton") : { total: 0 });
    }),
  );

  render(<SEODashboardPage />);
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(
    "SEO dashboard unavailable: Search data is temporarily unavailable",
  );
  expect(screen.queryByRole("figure")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("of 1 searches are on the first page")).toBeInTheDocument();
  expect(screen.getByText("pest control bradenton")).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("prevents an older load from replacing a newer dashboard response", async () => {
  const older = [deferred(), deferred()];
  let calls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((url) => {
      calls += 1;
      if (calls <= 2) return older[calls - 1].promise;
      return Promise.resolve(
        reply(String(url).includes("/rankings") ? rankings("newer keyword") : { total: 0 }),
      );
    }),
  );

  render(
    <React.StrictMode>
      <SEODashboardPage />
    </React.StrictMode>,
  );

  expect(await screen.findByText("newer keyword")).toBeInTheDocument();
  await act(async () => {
    older[0].resolve(reply(rankings("older keyword")));
    older[1].resolve(reply({ total: 0 }));
  });
  await waitFor(() => expect(screen.getByText("newer keyword")).toBeInTheDocument());
  expect(screen.queryByText("older keyword")).not.toBeInTheDocument();
});
