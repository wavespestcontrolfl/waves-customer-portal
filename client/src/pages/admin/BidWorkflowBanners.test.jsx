// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import BidWorkflowBanners from "./BidWorkflowBanners";

afterEach(cleanup);

const wrap = (node) => render(<MemoryRouter>{node}</MemoryRouter>);

it("shows the federal SCA wage-floor reminder on open SAM.gov or federal bids", () => {
  wrap(<BidWorkflowBanners bid={{ id: "b1", source: "sam_gov", status: "new" }} />);
  expect(screen.getByTestId("bid-sca-reminder")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Check SAM.gov wage determinations" }))
    .toHaveAttribute("href", "https://sam.gov/content/wage-determinations");
  expect(screen.queryByTestId("bid-won-handoff")).toBeNull();
});

it("shows the won handoff panel with linked proposal, customers, and schedule links", () => {
  wrap(
    <BidWorkflowBanners
      bid={{ id: "b2", source: "gov_email", status: "won", estimate_id: "est-99" }}
      estimate={{ proposal_path: "/admin/estimates/est-99/proposal" }}
    />,
  );
  expect(screen.getByTestId("bid-won-handoff")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open linked proposal" }))
    .toHaveAttribute("href", "/admin/estimates/est-99/proposal");
  expect(screen.getByRole("link", { name: "Open Customers" })).toHaveAttribute("href", "/admin/customers");
  expect(screen.getByRole("link", { name: "Open Schedule" })).toHaveAttribute("href", "/admin/schedule");
  expect(screen.queryByTestId("bid-sca-reminder")).toBeNull();
});

it("renders nothing for non-federal open bids or decided non-won bids", () => {
  const { container } = wrap(<BidWorkflowBanners bid={{ id: "b3", source: "gov_email", status: "no_bid" }} />);
  expect(container).toBeEmptyDOMElement();
});
