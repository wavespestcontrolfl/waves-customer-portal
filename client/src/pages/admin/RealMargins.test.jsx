// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixture from "./real-margins.fixture.json";

const adminFetch = vi.fn();
vi.mock("../../lib/adminFetch", () => ({ adminFetch: (...args) => adminFetch(...args) }));
vi.mock("../../components/ProductPhoto", () => ({ BesideProductPhoto: ({ children }) => <span>{children}</span>, ProductPhotoById: () => null }));

import RealMargins from "./RealMargins";
import { monthProduct, plannedProduct, shortProduct } from "./margin-heads";

const answer = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });
const show = (lastPriceRequest = { current: Promise.resolve() }) => render(<MemoryRouter><RealMargins lastPriceRequest={lastPriceRequest} /></MemoryRouter>);

/** Opens the service, then finds the plan inside it. */
const plan = async (service, name) => {
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${service}`) }));
  return screen.getByRole("button", { name });
};

afterEach(cleanup);
beforeEach(() => { adminFetch.mockReset(); adminFetch.mockImplementation(() => answer(fixture)); });

it("shows what each service should keep beside what it made, red under the target", async () => {
  show();
  const list = within(await screen.findByRole("group", { name: "Margin before office" }));
  // 40 quarterly visits and 10 bi-monthly ones: $4,118.50 of $5,300 should stay, and $2,601.80 of $4,500 did.
  expect(list.getByRole("button", { name: /^Pest/ }).textContent).toBe("Pest78%58%");
  expect(list.getByRole("button", { name: /^Lawn/ }).textContent).toBe("Lawn49%25%");
  expect(list.getByText("25%")).toHaveClass("text-alert-fg");
  expect(list.getByText("49%")).not.toHaveClass("text-alert-fg");
  expect(list.getByRole("button", { name: /^Monthly mosquito/ })).toHaveTextContent("75%Few visits");
  expect(list.getByRole("button", { name: /^Flea/ })).toHaveTextContent("81%No visits");
});

it("keeps the plans that repeat apart from the one-time jobs", async () => {
  show();
  const names = async (title) => within(await screen.findByRole("region", { name: title })).getAllByRole("button").map((button) => button.textContent.replace(/[$\d].*$/, ""));
  expect(await names("Recurring")).toEqual(["Pest", "Lawn", "Monthly mosquito"]);
  expect(await names("One-time")).toEqual(["Flea, "]);
  expect(screen.getByRole("region", { name: "One-time" })).toHaveTextContent("Bee and wasp");
});

it("opens a service to what it loses, then each of its plans", async () => {
  show();
  const pest = await screen.findByRole("button", { name: /^Pest/ });
  fireEvent.click(pest);
  // Bills $16 under, driving $8.17 and products $6 over, and $0.40 of other bills, which rounds to nothing.
  expect(pest.parentElement).toHaveTextContent("Bills are $16 under the goalDollars a visitBills below the goal$16Driving$8Products$6Quarterly$110, 30 min78%63%Bi-monthly$90, 24 min77%19%");
});

const withPlans = (change) => adminFetch.mockImplementation(() => answer({ ...fixture, planned: fixture.planned.map((service) => ({ ...service, ...change(service) })) }));

it("gives no combined goal when no plan had a visit, and never guesses a mix", async () => {
  withPlans(({ of }) => of === "Pest" && { made: null });
  show();
  expect((await screen.findByRole("button", { name: /^Pest/ })).textContent).toBe("PestNo goalNo visits");
});

it("says which plan has no goal when its visits are in the total", async () => {
  withPlans(({ key }) => key === "pest_bimonthly" && { should: undefined, waiting: "No product list" });
  show();
  expect((await screen.findByRole("button", { name: /^Pest/ })).textContent).toBe("PestBi-monthly: No product listNo goal58%");
});

it("leaves a plan with no visits and no goal out of the total", async () => {
  withPlans(({ key }) => key === "pest_bimonthly" && { should: undefined, waiting: "No product list", made: null });
  show();
  expect((await screen.findByRole("button", { name: /^Pest/ })).textContent).toBe("Pest78%63%");
});

it("ranks no service that a third of its visits have no products or time for", async () => {
  const lose = (part) => fixture.planned.map((service) => (service.key === "lawn_12" ? { ...service, made: { ...service.made, [part]: 7 } } : service));
  for (const [part, what] of [["noProducts", "products"], ["noTime", "time"]]) {
    adminFetch.mockImplementation(() => answer({ ...fixture, planned: lose(part) }));
    const { unmount } = show();
    fireEvent.click(await plan("Lawn", /^12 visits/));
    expect(screen.getByText(`7 of 20 without ${what}`)).toHaveClass("text-alert-fg");
    expect(screen.getByText("Pest keeps 58% and should keep 78%")).toBeInTheDocument();
    unmount();
  }
});

it("shows a two-visit job by the job, and opens it by the visit", async () => {
  const [pest] = fixture.planned;
  adminFetch.mockImplementation(() => answer({ ...fixture, planned: [{ ...pest, trips: 2 }] }));
  show();
  const row = await plan("Pest", /^Quarterly/);
  expect(row).toHaveTextContent("$220, 60 min");
  fireEvent.click(row);
  expect(row.parentElement).toHaveTextContent("Price a visit$110.00$100.00");
  expect(screen.getByText("5 of 40 visits billed $0")).not.toHaveClass("text-alert-fg");
});

it("names the missing fact of a service with no figure, which does not open", async () => {
  show();
  expect(await screen.findByText("No product list")).toHaveClass("text-alert-fg");
  expect(screen.queryByRole("button", { name: /Bee and wasp/ })).not.toBeInTheDocument();
});

it("opens a service to both costs, its free visits and what its records miss", async () => {
  show();
  const pest = await plan("Pest", /^Quarterly/);
  fireEvent.click(pest);
  expect(pest.parentElement).toHaveTextContent("Price$110.00$100.005 of 40 visits billed $0Time on site30 min28 min31 of 40 estimated2 of 40 without timeLabor cost$17.50$16.33Drive time10 min24 minDrive cost$5.83$14.00Products$1.00$7.006 of 40 without productsKept$85.67$62.67Visits40Sample spray1.25 fl oz$1.00");
  expect(screen.getByText("5 of 40 visits billed $0")).toHaveClass("text-alert-fg");
  expect(screen.getByText("31 of 40 estimated")).not.toHaveClass("text-alert-fg");
  expect(screen.getByText("6 of 40 without products")).not.toHaveClass("text-alert-fg");
});

it("makes no average of a few visits", async () => {
  show();
  const mosquito = await screen.findByRole("button", { name: /^Monthly mosquito/ });
  fireEvent.click(mosquito);
  expect(mosquito.parentElement).toHaveTextContent("Price$108.001 of 3 visits billed $0Time on site30 minLabor cost");
  expect(mosquito.parentElement).toHaveTextContent("Visits3");
});

it("opens a lawn plan to its months, the lowest in the headline", async () => {
  show();
  const lawn = await plan("Lawn", /^12 visits/);
  fireEvent.click(lawn);
  expect(screen.getByText("October should keep the least, 37%")).toBeInTheDocument();
  expect(lawn.parentElement).toHaveTextContent("JanuarySample-TECH, Sample Spot$10.00, 39 min");
  expect(screen.getAllByText("37%").at(-1)).toHaveClass("text-alert-fg");
});

it("opens the free visits to their costs", async () => {
  show();
  const free = await screen.findByRole("button", { name: /^Free return visits/ });
  expect(free).toHaveTextContent("Free return visits12 visits5 of 12 without products$130$240");
  fireEvent.click(free);
  expect(screen.getByText("4 hours on the job")).toBeInTheDocument();
  expect(free.parentElement).toHaveTextContent("Driving10 minutes a trip planned$70$70");
  expect(screen.getByRole("link", { name: "Price match" })).toHaveAttribute("href", "/admin/inventory?tab=price-match");
});

/** The free visits with the products and months of the sample lawn visits. */
const freeWith = (change = (product) => product, lines) => {
  const { productLines, months, noProducts, noTime } = fixture.services.find(({ key }) => key === "lawn");
  const [returns] = fixture.free;
  adminFetch.mockImplementation(() => answer({ ...fixture, free: [{ ...returns, months, noProducts, noTime, productLines: lines || productLines.map(change) }] }));
  show();
};

it("says what is out of date, and what cost $0, on a product of the free visits", async () => {
  freeWith((product) => ({ ...product, stale: true, previousPrice: null }));
  fireEvent.click(await screen.findByRole("button", { name: /^Free return visits/ }));
  expect(screen.getByText("$30.00 for 50 lb, out of date, checked Dec 2")).toHaveClass("text-alert-fg");
  expect(screen.getByRole("link", { name: /Sample spray/ })).toHaveTextContent("No price");
  expect(screen.getByText("4 of 10 uses cost $0")).toHaveClass("text-alert-fg");
  expect(screen.getByRole("link", { name: /Sample spray/ })).toHaveAttribute("href", "/admin/inventory?tab=products&productId=sample-spray");
  expect(screen.getAllByText("Where the costs come from")[0].closest("div").parentElement).not.toHaveTextContent("Missing");
});

it("shows the five costliest products of the free visits, then the rest on Load", async () => {
  freeWith(undefined, Array.from({ length: 7 }, (_, i) => ({ ...fixture.services[1].productLines[0], id: `p${i}`, name: `Sample feed ${i}` })));
  fireEvent.click(await screen.findByRole("button", { name: /^Free return visits/ }));
  expect(screen.getAllByRole("link", { name: /Sample feed/ })).toHaveLength(5);
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  expect(screen.getAllByRole("link", { name: /Sample feed/ })).toHaveLength(7);
});

it("opens a month of the free visits to its own costs and products", async () => {
  freeWith();
  fireEvent.click(await screen.findByRole("button", { name: /^Free return visits/ }));
  const month = screen.getByRole("button", { name: /^December ?10 visits/ });
  expect(screen.queryByText("8 of 10 trips tracked")).not.toBeInTheDocument();
  fireEvent.click(month);
  expect(screen.getByText("8 of 10 trips tracked")).toBeInTheDocument();
  expect(screen.getByText("200 lb")).toBeInTheDocument();
});

it("says No bill, not Few visits, where enough visits billed nothing", async () => {
  const [pest] = fixture.planned;
  adminFetch.mockImplementation(() => answer({ ...fixture, planned: [{ ...pest, items: [{ ...pest.items[0], unit: null }], made: { ...pest.made, price: 0, unbilled: 40, marginPct: null } }] }));
  show();
  const row = await plan("Pest", /^Quarterly/);
  expect(row).toHaveTextContent("No bill");
  fireEvent.click(row);
  expect(screen.getByText("1.25")).toBeInTheDocument();
});

it("reads three months, and twelve when asked", async () => {
  show();
  await screen.findByRole("group", { name: "Margin before office" });
  expect(adminFetch).toHaveBeenLastCalledWith("/admin/job-costs/margins?months=3");
  fireEvent.change(screen.getByLabelText("Time"), { target: { value: "12" } });
  await waitFor(() => expect(adminFetch).toHaveBeenLastCalledWith("/admin/job-costs/margins?months=12"));
});

it("names the largest gap under plan and takes the office bills off one month", async () => {
  show();
  expect(await screen.findByText("Lawn keeps 25% and should keep 49%")).toBeInTheDocument();
  expect(screen.getByText("November kept $1,600 after office bills")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("shows what the ads cost under the services, and each platform on a tap", async () => {
  show();
  const ads = await screen.findByRole("button", { name: /^Ads/ });
  expect(ads).toHaveTextContent("Ads2% of sales$300");
  fireEvent.click(ads);
  expect(screen.getByText("Google Ads").parentElement).toHaveTextContent("$115.30");
  expect(screen.getByText("Google Local Services").parentElement).toHaveTextContent("$184.70");
});

it("says $0 when no ads ran", async () => {
  adminFetch.mockImplementation(() => answer({ ...fixture, ads: [] }));
  show();
  expect((await screen.findByText("Ads")).parentElement).toHaveTextContent("Ads$0");
  expect(screen.queryByRole("button", { name: /^Ads/ })).not.toBeInTheDocument();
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

it("waits for a price that is still being saved", async () => {
  let saved;
  show({ current: new Promise((resolve) => { saved = resolve; }) });
  await Promise.resolve();
  expect(adminFetch).not.toHaveBeenCalled();
  saved();
  expect(await screen.findByRole("group", { name: "Margin before office" })).toBeInTheDocument();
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

it("shortens a product to its grade", () => {
  expect(shortProduct("LESCO 10-0-22 50% PolyPlus Turfgrass Granular Fertilizer")).toBe("LESCO 10\u20110\u201122");
  expect(shortProduct("Yard sign stake 16in plastic (Sample)")).toBe("Yard sign stake 16in plastic");
});

it("shortens a planned product to what staff call it", () => {
  expect(plannedProduct("LESCO Stonewall 0.37% 18-0-10")).toBe("Stonewall 18\u20110\u201110");
  expect(["LESCO Nutra-TECH T&O Micronutrient Package", "Celsius WG", "Arena 50 WDG", "LESCO 24-0-11"].map(monthProduct)).toEqual(["Nutra-TECH", "Celsius", "Arena", "24\u20110\u201111"]);
});
