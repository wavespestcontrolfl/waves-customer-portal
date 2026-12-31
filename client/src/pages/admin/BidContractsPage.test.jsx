// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/adminFetch", () => ({ adminFetch }));
import BidContractsPage from "./BidContractsPage";

const contract = (over) => ({
  id: "c1", name: "Field weed control", buyer: "Sample County Schools", holder: "Competitor A", yearly_price: 62000, ends_on: "2027-03-15",
  renewals_left: 0, email: "purchasing@example.gov", is_hoa: false, asked_step: null, asked_at: null, asked_unsure: false, days_left: 75, step: "ask", ...over,
});
const LIST = [
  contract(),
  contract({ id: "c2", name: "Common areas", buyer: "Sample Lakes HOA", is_hoa: true, step: "write", email: null }),
  contract({ id: "c3", name: "Public housing", step: "pricing", renewals_left: 1, ends_on: "2028-02-29", days_left: 153 }),
  contract({ id: "c4", name: "City buildings", step: null, renewals_left: 2, days_left: 274 }),
];
const reply = (contracts, status = 200) => ({ ok: status < 300, status, json: async () => ({ contracts }) });
const refuse = (error, status) => ({ ok: status < 300, status, json: async () => ({ error }) });
const show = (url = "/admin/bids?tab=contracts") => render(<MemoryRouter initialEntries={[url]}><BidContractsPage /></MemoryRouter>);
const button = (name) => screen.getByRole("button", { name });
const lastBody = () => adminFetch.mock.calls.at(-1)[1].body;

beforeEach(() => { localStorage.clear(); adminFetch.mockReset().mockResolvedValue(reply(LIST)); });
afterEach(cleanup);

it("groups contracts by how soon they end, each with its one next step", async () => {
  show();
  await screen.findByText("Field weed control");
  const rows = (title) => within(screen.getByRole("heading", { name: title }).parentElement).getAllByRole("listitem").map((row) => row.textContent);
  expect(rows("Within 3 months")).toEqual([
    "Field weed controlSample County SchoolsEnds Mar 15, 2027No renewals leftAsk", "Common areasSample Lakes HOAEnds Mar 15, 2027Write",
  ]);
  expect(rows("Within 6 months")).toEqual(["Public housingSample County SchoolsEnds Feb 29, 2028Pricing"]);
  expect(rows("Later")).toEqual(["City buildingsSample County SchoolsEnds Mar 15, 2027"]);
});

it("sends the email the office reviewed, then shows it as sent", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Ask about the new bid: Field weed control" }));
  expect(screen.getByLabelText("To")).toHaveValue("purchasing@example.gov");
  expect(screen.getByLabelText("Message").value).toContain('"Field weed control" appears to end Mar 15, 2027.');
  fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Next bid" } });
  adminFetch.mockResolvedValueOnce(refuse("Check the Sent folder before retrying.", 202));
  fireEvent.click(button("Send"));
  expect(await screen.findByText("Check the Sent folder before retrying.")).toBeInTheDocument();
  expect(screen.getByLabelText("Subject")).toHaveValue("Next bid");
  adminFetch.mockResolvedValueOnce(reply([contract({ asked_step: "ask", asked_at: "2026-12-31T01:00:00Z" })]));
  fireEvent.click(button("Send"));
  expect(await screen.findByText("Sent Dec 30")).toBeInTheDocument();
  expect(adminFetch.mock.calls.at(-1)[0]).toBe("/admin/bid-contracts/c1/send");
  expect(lastBody()).toMatchObject({ step: "ask", ends_on: "2027-03-15", to: "purchasing@example.gov", subject: "Next bid" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("an email to an HOA waits for an address and says how to stop hearing from us", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Write to the HOA: Common areas" }));
  expect(button("Send")).toBeDisabled();
  expect(screen.getByLabelText("Message").value).toMatch(/Bradenton, FL 34211\n\nIf you would rather not hear from us/);
  fireEvent.change(screen.getByLabelText("To"), { target: { value: "board@example.com" } });
  expect(button("Send")).toBeEnabled();
});

it("opens the alert's contract, and Renewed moves the end date a year", async () => {
  show("/admin/bids?tab=contracts&contract=c3");
  expect(await screen.findByText("Feb 29, 2028, 153 days")).toBeInTheDocument();
  expect(screen.getByText("$62,000 a year")).toBeInTheDocument();
  fireEvent.click(button("Renewed"));
  expect(screen.getByLabelText("New end date")).toHaveValue("2029-02-28");
  fireEvent.click(button("Save"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(lastBody()).toEqual({ from: "2028-02-29", ends_on: "2029-02-28" });
  fireEvent.click(button("Close"));
  expect(button("Open City buildings")).toBeInTheDocument();
});

it("adds a contract typed in by hand", async () => {
  adminFetch.mockResolvedValueOnce(reply([]));
  show();
  fireEvent.click(await screen.findByRole("button", { name: "New contract" }));
  expect(button("Save")).toBeDisabled();
  for (const [label, value] of [["Work", "Fire ants"], ["Agency or community", "Sample County"], ["End date", "2027-11-14"], ["Renewals left", "2"], ["Dollars a year", "$21,000"]]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(button("Save"));
  expect(await screen.findByText("City buildings")).toBeInTheDocument();
  expect(lastBody()).toEqual({ name: "Fire ants", buyer: "Sample County", holder: "", yearly_price: "21000", ends_on: "2027-11-14", renewals_left: "2", email: "", is_hoa: false });
});

it("an email that may have gone out says so, and warns before it is sent again", async () => {
  adminFetch.mockResolvedValue(reply([contract({ asked_step: "ask", asked_at: "2026-12-30T15:00:00Z", asked_unsure: true })]));
  show("/admin/bids?tab=contracts&contract=c1");
  expect(await screen.findByText("May have sent Dec 30")).toBeInTheDocument();
  fireEvent.click(button("Ask about the new bid"));
  expect(screen.getByText("This may have gone out already. Check the Sent folder first.")).toBeInTheDocument();
  fireEvent.click(button("Send"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(lastBody().asked_at).toBe("2026-12-30T15:00:00Z");
});

it("New contract waits for the list, so a slow list never hides a new one", async () => {
  let answer;
  adminFetch.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  show();
  expect(button("New contract")).toBeDisabled();
  answer(reply(LIST));
  await waitFor(() => expect(button("New contract")).toBeEnabled());
});
