// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixture from "./real-margins.fixture.json";

const adminFetch = vi.fn();
vi.mock("../../lib/adminFetch", () => ({ adminFetch: (...args) => adminFetch(...args) }));
vi.mock("../../components/ProductPhoto", () => ({ BesideProductPhoto: ({ children }) => <span>{children}</span> }));

import RealMargins from "./RealMargins";
import { byMonth, shortProduct } from "./margin-heads";

const answer = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });
const show = (lastPriceRequest = { current: Promise.resolve() }) => render(<MemoryRouter><RealMargins lastPriceRequest={lastPriceRequest} /></MemoryRouter>);

afterEach(cleanup);
beforeEach(() => { adminFetch.mockReset(); adminFetch.mockImplementation(() => answer(fixture)); });

it("shows both margins and what makes them unsure on the closed row", async () => {
  show();
  const list = within(await screen.findByRole("group", { name: "Margin before office" }));
  const pest = list.getByRole("button", { name: /^Pest/ });
  expect(pest).toHaveTextContent("40 visits, $4,000 billed6 of 40 without products82%68%");
  expect(list.getByRole("button", { name: /^Mosquito/ })).toHaveTextContent("Mosquito3 visits, $300 billedToo few visits");
  expect(list.getByText("No data yet")).toBeInTheDocument();
  expect(list.getAllByRole("button").map((button) => button.textContent.match(/^[A-Z][a-z]+/)[0])).toEqual(["Pest", "Lawn", "Mosquito"]);
});

it("ranks no service with a third of its visits at no product cost, and marks only that in red", async () => {
  const services = fixture.services.map((service) => (service.key === "pest" ? { ...service, noProducts: 14 } : service));
  adminFetch.mockImplementation(() => answer({ ...fixture, services }));
  show();
  expect(await screen.findByText("14 of 40 without products")).toHaveClass("text-alert-fg");
  expect(screen.queryByText(/an hour, lawn/)).not.toBeInTheDocument();
});

it("names the larger gap, and ranks no service that a third of its visits have no time for", async () => {
  const services = fixture.services.map((service) => (service.key === "pest" ? { ...service, noTime: 20 } : service));
  adminFetch.mockImplementation(() => answer({ ...fixture, services }));
  show();
  expect(await screen.findByText("20 of 40 without time")).toHaveClass("text-alert-fg");
  expect(screen.queryByText(/an hour, lawn/)).not.toBeInTheDocument();
});

it("ranks only services with enough visits and takes the office bills off one month", async () => {
  show();
  expect(await screen.findByText("Pest keeps $91 an hour, lawn $72")).toBeInTheDocument();
  expect(screen.getByText("November kept $1,600 after office bills")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("opens a service to its costs, months and products, each linked to its own item", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: /^Lawn/ }));
  expect(screen.getByText("10 hours on the job")).toBeInTheDocument();
  expect(screen.getByText("15 of 20 trips tracked")).toBeInTheDocument();
  expect(screen.getByText("$30.00 for 50 lb, was $28.50")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /Sample spray/ })).toHaveTextContent("No price");
  expect(screen.getByText("4 of 10 uses cost $0")).toHaveClass("text-alert-fg");
  expect(screen.getByRole("link", { name: /Sample spray/ })).toHaveAttribute("href", "/admin/inventory?tab=products&productId=sample-spray");
  expect(screen.getByRole("link", { name: "SOP" })).toHaveAttribute("href", "/admin/dispatch?tab=protocols&view=lawn");
  expect(screen.getByRole("link", { name: "Price match" })).toHaveAttribute("href", "/admin/inventory?tab=price-match");
});

it("puts what the program and a 10-minute drive would cost beside what the visits did", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: /^Lawn/ }));
  const plan = screen.getAllByText("Against today's plan")[0].closest("div").parentElement;
  expect(plan).toHaveTextContent("Against today's planPlanRealWhole lawn18 of 20 visits$250$300Per 1,000 sq ft$2.50$3.00Only if foundWeeds, disease, insects$70Not in the plan$15All per 1,000 sq ft$3.85Driving10 minutes a trip planned$117$175");
  fireEvent.click(screen.getByRole("button", { name: /^November ?10 visits/ }));
  const month = screen.getAllByText("Against today's plan").at(-1).closest("div").parentElement;
  expect(month).toHaveTextContent("9 of 10 visitsNo price$180");
  expect(within(month).getByText("No price: Sample spray")).toHaveClass("text-alert-fg");
  expect(within(month).queryByText("Not in the plan")).not.toBeInTheDocument();
});

it("says how much of the cost is measured, and what is missing", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: /^Pest/ }));
  const basis = screen.getAllByText("Where the costs come from")[0].closest("div").parentElement;
  expect(basis).toHaveTextContent("MeasuredTracked drives, logged products, bills62%62%EstimatedStandard minutes, untracked drives38%38%Missing products6 of 40 visitsMissing time2 of 40 visits");
});

it("names nothing missing where every visit has its products and time", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: /^Lawn/ }));
  expect(screen.getAllByText("Where the costs come from")[0].closest("div").parentElement).not.toHaveTextContent("Missing");
});

it("holds pest to its list of amounts from the day the list began, with no lawn lines", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: /^Pest/ }));
  const plan = screen.getAllByText("Against today's plan")[0].closest("div").parentElement;
  expect(plan).toHaveTextContent(/Planned products12 of 40 visits, since .*10\$24\$30Not in the plan\$5Driving/);
  expect(plan).not.toHaveTextContent("1,000 sq ft");
});

it("holds a service with no stored amounts against the drive only", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: /^Mosquito/ }));
  expect(screen.getAllByText("Against today's plan").length).toBeGreaterThan(0);
  expect(screen.queryByText("Planned products")).not.toBeInTheDocument();
});

it("says when the services do not add up to the job costs", async () => {
  adminFetch.mockImplementation(() => answer({ ...fixture, reconciled: false }));
  show();
  expect(await screen.findByText("These services do not add up to the job costs.")).toBeInTheDocument();
});

it("says a failed read and reads again on Retry", async () => {
  adminFetch.mockImplementationOnce(() => answer({ error: "no" }, false));
  show();
  expect(await screen.findByText("The margins did not load.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("group", { name: "Margin before office" })).toBeInTheDocument();
  expect(screen.queryByText("The margins did not load.")).not.toBeInTheDocument();
});

it("reads twelve months when asked", async () => {
  show();
  await screen.findByRole("group", { name: "Margin before office" });
  fireEvent.change(screen.getByLabelText("Time"), { target: { value: "12" } });
  await waitFor(() => expect(adminFetch).toHaveBeenLastCalledWith("/admin/job-costs/margins?months=12"));
});

it("waits for a price that is still being saved", async () => {
  let saved;
  show({ current: new Promise((resolve) => { saved = resolve; }) });
  await Promise.resolve();
  expect(adminFetch).not.toHaveBeenCalled();
  saved();
  expect(await screen.findByRole("group", { name: "Margin before office" })).toBeInTheDocument();
});

it("does not call an out-of-date price current", async () => {
  const services = fixture.services.map((service) => ({ ...service, productLines: service.productLines.map((product) => ({ ...product, stale: true, previousPrice: null })) }));
  adminFetch.mockImplementation(() => answer({ ...fixture, services }));
  show();
  fireEvent.click(await screen.findByRole("button", { name: /^Lawn/ }));
  expect(screen.getByText("$30.00 for 50 lb, out of date, checked Dec 2")).toHaveClass("text-alert-fg");
});

it("opens a month of a service to its own costs and products", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: /^Lawn/ }));
  const month = screen.getByRole("button", { name: /^December ?10 visits/ });
  expect(month).toHaveTextContent("December10 visits, $800 billed64%47%");
  expect(screen.queryByText("8 of 10 trips tracked")).not.toBeInTheDocument();
  fireEvent.click(month);
  expect(screen.getByText("8 of 10 trips tracked")).toBeInTheDocument();
  expect(screen.getByText("200 lb")).toBeInTheDocument();
  expect(screen.getByText("$120.00")).toBeInTheDocument();
});

it("does not show an hour's profit as $0 when no time is known", async () => {
  const services = fixture.services.map((service) => (service.key === "lawn" ? { ...service, buyer: { ...service.buyer, keptPerHour: null } } : service));
  adminFetch.mockImplementation(() => answer({ ...fixture, services }));
  show();
  fireEvent.click(await screen.findByRole("button", { name: /^Lawn/ }));
  expect(screen.getByText("No time")).toBeInTheDocument();
});

it("says how many finished visits it leaves out, and nothing when there are none", async () => {
  adminFetch.mockImplementation(() => answer({ ...fixture, leftOut: 2 }));
  const { unmount } = show();
  expect(await screen.findByText("2 finished visits without costs are not counted here.")).toBeInTheDocument();
  unmount();
  adminFetch.mockImplementation(() => answer({ ...fixture, leftOut: 0 }));
  show();
  await screen.findByRole("button", { name: /^Lawn/ });
  expect(screen.queryByText(/not counted here/)).toBeNull();
});

it("shows the five costliest products, then the rest on Load", async () => {
  const lines = Array.from({ length: 7 }, (_, i) => ({ ...fixture.services[1].productLines[0], id: `p${i}`, name: `Sample feed ${i}` }));
  adminFetch.mockImplementation(() => answer({ ...fixture, services: fixture.services.map((service) => ({ ...service, productLines: lines })) }));
  show();
  fireEvent.click(await screen.findByRole("button", { name: /^Lawn/ }));
  expect(screen.getAllByRole("link", { name: /Sample feed/ })).toHaveLength(5);
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  expect(screen.getAllByRole("link", { name: /Sample feed/ })).toHaveLength(7);
});

it("draws the months that have enough visits, and none when only one has", () => {
  const month = (key, visits, marginPct) => ({ month: key, visits, buyer: { marginPct } });
  const head = byMonth([month("2026-10", 12, 38), month("2026-11", 3, -90), month("2026-12", 20, 51.7)]);
  expect(head.say).toBe("December made 52%, October 38%");
  expect(head.points.map(({ label }) => label)).toEqual(["Oct", "Dec"]);
  expect(byMonth([month("2026-11", 3, 10), month("2026-12", 20, 50)])).toBeNull();
});

it("shortens a product to its grade", () => {
  expect(shortProduct("LESCO 10-0-22 50% PolyPlus Turfgrass Granular Fertilizer")).toBe("LESCO 10\u20110\u201122");
  expect(shortProduct("Yard sign stake 16in plastic (Sample)")).toBe("Yard sign stake 16in plastic");
});
