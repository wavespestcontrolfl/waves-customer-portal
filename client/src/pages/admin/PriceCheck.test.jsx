// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixture from "./price-check.fixture.json";

const adminFetch = vi.fn();
vi.mock("../../lib/adminFetch", () => ({ adminFetch: (...args) => adminFetch(...args) }));
import PriceCheck from "./PriceCheck";
import { costOfHigherPrices, openedAndLost } from "./price-check-heads";

const answer = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });
const show = () => render(<MemoryRouter><PriceCheck lastPriceRequest={{ current: Promise.resolve() }} /></MemoryRouter>);
const group = async (name) => within(await screen.findByRole("group", { name }));

beforeEach(() => { adminFetch.mockReset(); adminFetch.mockImplementation(() => answer(fixture)); });
afterEach(cleanup);

it("puts a price that is off first, and says its answer in words", async () => {
  show();
  expect((await group("Services")).getAllByRole("button").map((row) => row.textContent)).toEqual([
    "Recurring pest71 of 148 won, $44 a monthToo high", "Recurring lawn14 of 34 won, $72 a monthToo low",
    "Rodent trapping13 of 26 won, $395About right", "Recurring mosquito3 of 9 won, $65 a monthNot enough data",
  ]);
});

it("opens a service to its numbers, then to one size of home", async () => {
  show();
  fireEvent.click((await group("Services")).getByRole("button", { name: /^Recurring pest/ }));
  expect(screen.getByText("Price for a 45% margin").parentElement.parentElement).toHaveTextContent("$27.20 a month");
  expect((await group("Services")).getByText("70 estimates")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^1,500 to 2,499 sq ft/ }));
  expect(screen.getByText("36 estimates")).toBeInTheDocument();
});

it("shows a competitor's price beside ours, linked to the customer it came from", async () => {
  show();
  const told = await group("Competitor prices");
  expect(told.getByRole("link")).toHaveAttribute("href", "/admin/customers?customerId=c1");
  expect(told.getByRole("link")).toHaveTextContent("$120 a quarter$40 a month, ours $49");
  expect(told.getByText("Example Lawn")).toBeInTheDocument();
});

it("says so when no customer named a price", async () => {
  adminFetch.mockImplementation(() => answer({ ...fixture, services: [], bundles: 0, competitors: [] }));
  show();
  expect(await screen.findByText("No customer has named one in 12 months")).toBeInTheDocument();
  expect(screen.getByText("No services to compare yet")).toBeInTheDocument();
  expect(screen.queryByRole("group", { name: "Price check charts" })).not.toBeInTheDocument();
});

it("offers a retry when the read fails", async () => {
  adminFetch.mockImplementationOnce(() => answer({}, false));
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await group("Services");
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(2));
});

it("writes the chart lines from the numbers", () => {
  expect(costOfHigherPrices(fixture.services).say).toBe("Recurring pest wins 36% at higher prices, 59% at lower ones");
  expect(costOfHigherPrices(fixture.services.slice(2, 3))).toBeNull();
  expect(costOfHigherPrices([{ ...fixture.services[3], dearer: { of: 12, rate: 1 } }]).say).toBe("Higher prices did not lose sales in any service");
  expect(openedAndLost(fixture.services).say).toBe("28 lost estimates had been opened 5 times or more");
  expect(openedAndLost(fixture.services.slice(1))).toBeNull();
});
