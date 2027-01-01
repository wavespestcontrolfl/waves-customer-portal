// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixture from "./customer-margins.fixture.json";

const adminFetch = vi.fn();
vi.mock("../../lib/adminFetch", () => ({ adminFetch: (...args) => adminFetch(...args) }));
import CustomerMargins from "./CustomerMargins";

const answer = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });
const show = (saved = Promise.resolve()) => render(<MemoryRouter><CustomerMargins lastPriceRequest={{ current: saved }} /></MemoryRouter>);
const under = async () => within(await screen.findByRole("group", { name: "Under 45%" }));

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T17:00:00Z") }); adminFetch.mockReset(); adminFetch.mockImplementation(() => answer(fixture)); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("says how many customers are under the target and what the year keeps", async () => {
  show();
  const all = within(await screen.findByRole("group", { name: "All customers" }));
  expect(all.getByText("3 of 40 customers under 45%")).toBeInTheDocument();
  expect(all.getByText("6 booked visits at plan, no callbacks")).toBeInTheDocument();
  expect(all.getByText("$6,600")).toBeInTheDocument();
  expect(all.getByText("Cost with no bill").parentElement).toHaveTextContent("Cost with no bill5 customers");
  expect((await under()).getAllByRole("button").map((row) => row.textContent)).toEqual([
    "Sample Oak10 visits, $600 revenue25%", "Sample Palm4 visits, $160 revenue-25%", "Sample Pine3 visits, $180 revenue33%",
  ]);
});

it("waits for a price that is still being saved", async () => {
  let saved;
  show(new Promise((resolve) => { saved = resolve; }));
  await Promise.resolve();
  expect(adminFetch).not.toHaveBeenCalled();
  saved();
  await under();
  expect(adminFetch).toHaveBeenCalledTimes(1);
});

it("opens a customer to each service and links to the record", async () => {
  show();
  fireEvent.click((await under()).getByRole("button", { name: /^Sample Oak/ }));
  expect(screen.getByText("-50%")).toBeInTheDocument();
  expect(screen.getByText("$218 more")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Customer" })).toHaveAttribute("href", "/admin/customers?customerId=c1");
});

it("reads next year, and offers a retry when a read fails", async () => {
  show();
  await under();
  adminFetch.mockImplementation(() => answer({}, false));
  fireEvent.change(screen.getByLabelText("Year"), { target: { value: "2027" } });
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await waitFor(() => expect(adminFetch.mock.calls.map(([url]) => url.split("?")[1])).toEqual(["year=2026", "year=2027", "year=2027"]));
});
