// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import KeywordPlannerCard from "./KeywordPlannerCard";

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-admin-token" });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("KeywordPlannerCard", () => {
  it("makes zero network requests on mount", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const fetchIdeas = vi.fn();

    render(<KeywordPlannerCard fetchIdeas={fetchIdeas} />);
    expect(screen.getByText("SWFL Keyword Planner")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fetchIdeas).not.toHaveBeenCalled();

    cleanup();
    render(<KeywordPlannerCard />);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows an inline validation error when submitted with empty keywords and URL", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(<KeywordPlannerCard />);
    fireEvent.click(screen.getByRole("button", { name: "Check SWFL search volume" }));

    expect(screen.getByRole("alert")).toHaveTextContent(
      /Enter at least one seed keyword or a landing-page URL/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("renders keyword volume, competition, and low/high top-of-page bids from /api/admin/ads/keyword-ideas", async () => {
    const fetchMock = vi.fn(async (url, options) => {
      expect(url).toBe(
        "/api/admin/ads/keyword-ideas?keywords=pest+control+bradenton%2Ctermite+inspection&url=https%3A%2F%2Fwavespestcontrol.com",
      );
      expect(options.headers.Authorization).toBe("Bearer synthetic-admin-token");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          configured: true,
          ideas: [
            {
              keyword: "pest control bradenton",
              avgMonthlySearches: 1300,
              competition: "HIGH",
              competitionIndex: 87,
              lowTopOfPageBidDollars: 6.45,
              highTopOfPageBidDollars: 18.75,
            },
            {
              keyword: "termite inspection bradenton",
              avgMonthlySearches: 390,
              competition: "MEDIUM",
              lowTopOfPageBidDollars: 4.1,
              highTopOfPageBidDollars: null,
            },
          ],
          nextPageToken: null,
          totalSize: 2,
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<KeywordPlannerCard />);
    fireEvent.change(screen.getByLabelText(/Seed keywords/i), {
      target: { value: "pest control bradenton, termite inspection" },
    });
    fireEvent.change(screen.getByLabelText(/Landing-page URL/i), {
      target: { value: "https://wavespestcontrol.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check SWFL search volume" }));

    const table = await screen.findByRole("table", { name: "SWFL keyword ideas" });
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent("pest control bradenton");
    expect(rows[1]).toHaveTextContent("1,300");
    expect(rows[1]).toHaveTextContent("HIGH (87)");
    expect(rows[1]).toHaveTextContent("$6.45");
    expect(rows[1]).toHaveTextContent("$18.75");

    expect(rows[2]).toHaveTextContent("termite inspection bradenton");
    expect(rows[2]).toHaveTextContent("390");
    expect(rows[2]).toHaveTextContent("MEDIUM");
    expect(rows[2]).toHaveTextContent("$4.10");
    expect(rows[2]).toHaveTextContent("—");
  });

  it("paginates cleanly when nextPageToken is returned and Load next page is clicked", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          configured: true,
          ideas: [
            {
              keyword: "lawn care sarasota",
              avgMonthlySearches: 880,
              competition: "HIGH",
              lowTopOfPageBidDollars: 5.2,
              highTopOfPageBidDollars: 14.0,
            },
          ],
          nextPageToken: "page-token-2",
          totalSize: 2,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          configured: true,
          ideas: [
            {
              keyword: "lawn pest control sarasota",
              avgMonthlySearches: 210,
              competition: "LOW",
              lowTopOfPageBidDollars: 3.0,
              highTopOfPageBidDollars: 8.5,
            },
          ],
          nextPageToken: null,
          totalSize: 2,
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    render(<KeywordPlannerCard />);
    fireEvent.change(screen.getByLabelText(/Seed keywords/i), {
      target: { value: "lawn care sarasota" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check SWFL search volume" }));

    expect(await screen.findByText("lawn care sarasota")).toBeInTheDocument();
    const loadNextBtn = screen.getByRole("button", { name: "Load next page" });
    fireEvent.click(loadNextBtn);

    expect(await screen.findByText("lawn pest control sarasota")).toBeInTheDocument();
    expect(screen.getByText("lawn care sarasota")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load next page" })).not.toBeInTheDocument();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(
      "/api/admin/ads/keyword-ideas?keywords=lawn+care+sarasota&pageToken=page-token-2",
    );

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => {
      expect(screen.queryByRole("table")).not.toBeInTheDocument();
    });
    expect(screen.getByLabelText(/Seed keywords/i)).toHaveValue("");
  });

  it("renders a clean error message on API error", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 502,
      json: async () => ({ error: "Google Ads Keyword Planner failed: quota exceeded" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    render(<KeywordPlannerCard />);
    fireEvent.change(screen.getByLabelText(/Seed keywords/i), {
      target: { value: "pest control sarasota" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check SWFL search volume" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Google Ads Keyword Planner failed: quota exceeded",
    );
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("handles unconfigured and empty responses gracefully and supports custom fetchIdeas prop", async () => {
    const customFetch = vi
      .fn()
      .mockResolvedValueOnce({ configured: false, ideas: [], nextPageToken: null, totalSize: 0 })
      .mockResolvedValueOnce({ configured: true, ideas: [], nextPageToken: null, totalSize: 0 });

    render(<KeywordPlannerCard fetchIdeas={customFetch} />);
    fireEvent.change(screen.getByLabelText(/Landing-page URL/i), {
      target: { value: "https://wavespestcontrol.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check SWFL search volume" }));

    expect(
      await screen.findByText(/Google Ads Keyword Planner is not configured yet/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Check SWFL search volume" }));
    expect(
      await screen.findByText("No SWFL keyword ideas found for that query."),
    ).toBeInTheDocument();
    expect(customFetch).toHaveBeenCalledTimes(2);
  });
});
