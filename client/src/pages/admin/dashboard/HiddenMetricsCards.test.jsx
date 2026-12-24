// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import CashRunwayCard from "./CashRunwayCard";

afterEach(cleanup);

describe("CashRunwayCard", () => {
  it("renders bank balance, card owed, 13-week lows, alerts on negative balance, and links to Banking", () => {
    render(
      <MemoryRouter>
        <CashRunwayCard
          data={{
            window_end: "2027-02-25",
            opening: { bank_usd: 18400, partial: false, card_owed_usd: 2150 },
            expected_available: true,
            lowest: {
              booked: { week_start: "2027-01-11", usd: -450 },
              expected: { week_start: "2026-12-14", usd: 11200 },
            },
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText("$18,400")).toBeInTheDocument();
    expect(screen.getByText("$2,150")).toBeInTheDocument();
    expect(screen.getByText("-$450").className).toContain("text-alert-fg");
    expect(screen.getByText("$11,200")).toBeInTheDocument();
    expect(screen.getByText("week of Jan 11")).toBeInTheDocument();
    expect(screen.getByText("week of Dec 14")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open cash forecast/ })).toHaveAttribute("href", "/admin/banking?tab=forecast");
  });

  it("says that the card total is partial when a card is missing from it", () => {
    render(
      <MemoryRouter>
        <CashRunwayCard
          data={{
            opening: { bank_usd: 18400, partial: true, card_owed_usd: 2150, card_partial: true },
            lowest: { booked: { week_start: "2027-01-11", usd: -450 }, expected: { week_start: "2026-12-14", usd: 11200 } },
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText("$2,150")).toBeInTheDocument();
    expect(screen.getByText("partial card feed")).toBeInTheDocument();
    expect(screen.getByText("week of Jan 11 · partial card feed")).toBeInTheDocument();
    expect(screen.getByText("week of Dec 14 · partial card feed")).toBeInTheDocument();
  });

  it("without a bank balance the two lows are a net change, never an alert", () => {
    render(
      <MemoryRouter>
        <CashRunwayCard
          data={{
            opening: { bank_usd: null, partial: false, card_owed_usd: null },
            expected_available: false,
            lowest: { booked: { week_start: "2027-01-11", usd: -450 }, expected: null },
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText("bank feed unavailable")).toBeInTheDocument();
    expect(screen.getByText("card feed unavailable")).toBeInTheDocument();
    expect(screen.getByText("13-Wk Net Low (Booked)")).toBeInTheDocument();
    expect(screen.getByText("-$450").className).not.toContain("text-alert-fg");
    expect(screen.getAllByText("net cash change · opening balance unknown")).toHaveLength(2);
  });
});
