// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import BidReadinessCard from "./BidReadinessCard";

afterEach(cleanup);

const wrap = (node) => render(<MemoryRouter>{node}</MemoryRouter>);

it("renders nothing when readiness is absent", () => {
  const { container } = wrap(<BidReadinessCard readiness={null} />);
  expect(container).toBeEmptyDOMElement();
});

it("shows blocked status, kit coverage link, blockers, warnings, and per-bid actions", () => {
  wrap(
    <BidReadinessCard
      readiness={{
        status: "blocked",
        kit_coverage: { ready: 2, total: 6, percent: 33, unavailable: false, items: [] },
        pricing: {
          linked: true,
          estimate_id: "est-1",
          valid_through: "2026-12-15",
          revenue_total: 8000,
          cost_total: 6000,
          gross_margin_pct: 25,
          costing_complete: true,
        },
        blockers: [{ code: "kit_item_not_ready", message: "FDACS business license copy is Missing in Bid Kit" }],
        warnings: [{ code: "thin_margin", message: "Estimated gross margin is 25% (below 35% target floor) — review pricing before submitting." }],
        per_bid_actions: [{ key: "insurance_certificate", notarized: false, message: "Certificate of insurance: request a fresh copy naming this agency/GC for this bid" }],
      }}
    />,
  );

  expect(screen.getByText("Blocked")).toBeInTheDocument();
  expect(screen.getByText(/2 of 6 required papers ready \(33%\)/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open Bid kit" })).toHaveAttribute("href", "/admin/bids?tab=kit");
  expect(screen.getByText("Revenue $8,000.00")).toBeInTheDocument();
  expect(screen.getByText("Cost $6,000.00")).toBeInTheDocument();
  expect(screen.getByText("25% gross margin (thin)")).toBeInTheDocument();
  expect(screen.getByText("Valid through 2026-12-15")).toBeInTheDocument();
  expect(screen.getByText("FDACS business license copy is Missing in Bid Kit")).toBeInTheDocument();
  expect(screen.getByText(/below 35% target floor/)).toBeInTheDocument();
  expect(screen.getByText(/request a fresh copy naming this agency\/GC/)).toBeInTheDocument();
});

it("shows ready status and healthy margin without blockers or warnings", () => {
  wrap(
    <BidReadinessCard
      readiness={{
        status: "ready",
        kit_coverage: { ready: 5, total: 5, percent: 100, unavailable: false, items: [] },
        pricing: {
          linked: true,
          estimate_id: "est-2",
          valid_through: null,
          revenue_total: 10000,
          cost_total: 4500,
          gross_margin_pct: 55,
          costing_complete: true,
        },
        blockers: [],
        warnings: [],
        per_bid_actions: [],
      }}
    />,
  );

  expect(screen.getByText("Ready to submit")).toBeInTheDocument();
  expect(screen.getByText(/5 of 5 required papers ready \(100%\)/)).toBeInTheDocument();
  expect(screen.getByText("55% gross margin")).toBeInTheDocument();
  expect(screen.queryByText("Blockers")).toBeNull();
  expect(screen.queryByText("Warnings")).toBeNull();
});

it("shows unavailable notice when Bid Kit could not be read", () => {
  wrap(
    <BidReadinessCard
      readiness={{
        status: "blocked",
        kit_coverage: { ready: 0, total: 5, percent: null, unavailable: true, items: [] },
        pricing: { linked: false },
        blockers: [{ code: "kit_unavailable", message: "Bid Kit could not be read right now — reload before verifying required papers." }],
        warnings: [],
        per_bid_actions: [],
      }}
    />,
  );

  expect(screen.getByText(/Bid kit could not be read right now/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open Bid kit" })).toHaveAttribute("href", "/admin/bids?tab=kit");
});
