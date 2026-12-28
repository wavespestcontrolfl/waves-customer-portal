// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixture from "./margin-findings.fixture.json";

const adminFetch = vi.fn();
vi.mock("../../lib/adminFetch", () => ({ adminFetch: (...args) => adminFetch(...args) }));
import MarginFindings from "./MarginFindings";

const answer = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });
const show = () => render(<MemoryRouter><MarginFindings lastPriceRequest={{ current: Promise.resolve() }} /></MemoryRouter>);

beforeEach(() => { adminFetch.mockReset(); adminFetch.mockImplementation(() => answer(fixture)); });
afterEach(cleanup);

it("lists each finding with its dollars, and opens it to the customer or the bill", async () => {
  show();
  const rows = await screen.findAllByRole("button");
  expect(rows.map((row) => row.textContent)).toEqual(["Prepaid years booked too high2 customers$540", "Free return visits1 visit$38", "Commercial bills with no sales tax1 bill$24"]);
  rows.forEach((row) => fireEvent.click(row));
  expect(screen.getByRole("link", { name: /Sample Oak/ })).toHaveAttribute("href", "/admin/customers?customerId=c1");
  expect(screen.getByRole("link", { name: /Sample Elm/ })).toHaveAttribute("href", "/admin/invoices?invoice=i1");
});

it("shows nothing when there is nothing to check, and says when it did not load", async () => {
  adminFetch.mockImplementation(() => answer({ findings: [] }));
  const { container } = show();
  await vi.waitFor(() => expect(adminFetch).toHaveBeenCalled());
  expect(container).toBeEmptyDOMElement();
  cleanup();
  adminFetch.mockImplementation(() => answer({}, false));
  show();
  expect(await screen.findByText("The list to check did not load.")).toBeInTheDocument();
});
