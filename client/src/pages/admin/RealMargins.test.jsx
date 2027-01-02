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

/** The row of a service under its heading: Pest is under both. */
const rowOf = async (heading, service) => within(await screen.findByRole("region", { name: heading })).getByRole("button", { name: new RegExp(`^${service}`) });

/** Opens the service, then finds the plan inside it. */
const plan = async (service, name) => {
  fireEvent.click(await rowOf("Recurring", service));
  return screen.getByRole("button", { name });
};

afterEach(cleanup);
beforeEach(() => { adminFetch.mockReset(); adminFetch.mockImplementation(() => answer(fixture)); });

it("has the recurring services A to Z, then the one-time ones, then those with no visits", async () => {
  show();
  const list = within(await screen.findByRole("group", { name: "Contribution margin" }));
  // Pest: 50 of its 53 visits have a target. $4,118.50 of $5,300 should stay, and 58% of $4,500 did.
  const rows = (heading) => [...screen.getByRole("region", { name: heading }).children].slice(1).map((row) => row.textContent);
  expect(rows("Recurring")).toEqual(["Lawn49%25%", "Mosquito1 of 3 without products75%25%", "Pest78%58%", "Rodent bait stations78%67%", "Termite bait stationsNo targetNo visits", "Tree and shrubNo targetNo visits"]);
  expect(rows("One-time")).toEqual(["LawnNo targetNo visits", "MosquitoNo targetNo visits", "Pest89%87%", "Rodent trapping81%72%", "Termite slab pre-treatNo target70%"]);
  expect(screen.queryByRole("region", { name: "Other" })).not.toBeInTheDocument();
  expect(list.getAllByRole("button").at(-1).textContent).toBe("No visits");
  expect(list.getAllByText("25%")[0]).toHaveClass("text-alert-fg");
  expect(list.getByText("49%")).not.toHaveClass("text-alert-fg");
});

it("opens on iOS 17.2, which has no Map.groupBy or Object.groupBy", async () => {
  const saved = [Map.groupBy, Object.groupBy];
  Object.assign(Map, { groupBy: undefined });
  Object.assign(Object, { groupBy: undefined });
  try {
    show();
    expect(await rowOf("Recurring", "Pest")).toBeInTheDocument();
  } finally {
    Object.assign(Map, { groupBy: saved[0] });
    Object.assign(Object, { groupBy: saved[1] });
  }
});

it("puts work that no list knows under Other, never under One-time", async () => {
  withPlans(({ key }) => key.startsWith("Slab") && { of: "Gutter cleaning", heading: "Other" });
  show();
  expect(await rowOf("Other", "Gutter cleaning")).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "One-time" })).not.toHaveTextContent("Gutter");
});

it("totals a heading only when every visit under it has a target", async () => {
  show();
  const heading = async (name) => (await screen.findByRole("region", { name })).firstChild.textContent;
  expect([await heading("Recurring"), await heading("One-time")]).toEqual(["Recurring", "One-time"]);
  cleanup();
  withPlans(({ key }) => key.startsWith("Slab") && { made: null });
  show();
  // 12 visits at 89% and 8 at 81%, each by what it bills.
  expect(await heading("One-time")).toBe("One-time87%82%");
  cleanup();
  withPlans(({ key, made }) => (key.startsWith("Slab") && { made: null }) || (key === "rodent_trapping" && { made: { ...made, noProducts: 8 } }));
  show();
  expect(await heading("One-time")).toBe("One-time");
});

it("opens No visits to the services nobody had, with the target of each that has one", async () => {
  show();
  const idle = await screen.findByRole("button", { name: /^No visits/ });
  expect(screen.queryByText("Termite trenching")).not.toBeInTheDocument();
  fireEvent.click(idle);
  expect(idle.parentElement).toHaveTextContent("No visitsBee and waspNo product listNo targetFlea81%Termite trenchingNo target");
  expect(screen.getByText("No product list")).toHaveClass("text-alert-fg");
  expect(screen.queryByRole("button", { name: /Termite trenching|Bee and wasp/ })).not.toBeInTheDocument();
});

it("shows a target by itself as soon as the server has one", async () => {
  withPlans(({ key }) => key.startsWith("Slab") && { should: fixture.planned[0].should });
  show();
  expect((await rowOf("One-time", "Termite slab pre-treat")).textContent).toBe("Termite slab pre-treat78%70%");
});

it("opens Pest to where its shortfall comes from, then its plans, the one with no target on its own line", async () => {
  show();
  const pest = await rowOf("Recurring", "Pest");
  fireEvent.click(pest);
  // 40 visits at $23 and 10 at $59.67 under the target. The parts add up to it. The 3 with no plan named are in neither figure.
  expect(pest.parentElement).toHaveTextContent("Pest78%58%Revenue is $800 below targetShortfall, $1,517Revenue$800Driving$409Products$300Other bills$20Labor saved$12Visits503 more without a targetBi-monthly77%19%Pest controlNo target67%Quarterly78%63%");
  expect(pest.parentElement).not.toHaveTextContent("One-time");
  const bar = (name) => screen.getByText(name).closest("li").querySelector("[style*=background]").style.background;
  expect(bar("Labor saved")).not.toBe(bar("Driving"));
});

it("shows a shortfall of a dollar made of parts worth less, with no reason", async () => {
  const should = { price: 100, minutes: 2, labor: 1, driveMinutes: 2, drive: 1, products: 1, kept: 97, marginPct: 97 };
  const made = { visits: 10, unbilled: 0, noProducts: 0, noTime: 0, other: 0, price: 99.98, minutes: 2, labor: 1.02, driveMinutes: 2, drive: 1.02, products: 1, kept: 96.94, marginPct: 96.96 };
  withPlans(({ key }) => ({ pest_quarterly: { should, made }, pest_bimonthly: { made: null }, "Pest Control Service": { made: null } })[key]);
  show();
  const pest = await rowOf("Recurring", "Pest");
  expect(pest).toHaveTextContent("Pest97%97%");
  fireEvent.click(pest);
  expect(screen.queryByText(/Shortfall/)).not.toBeInTheDocument();
});

it("shows Actual however few the visits, and says under 30 that the volume is low, in the opened row only", async () => {
  for (const [visits, says] of [[1, "Visits, low volume1"], [29, "Visits, low volume29"], [30, "Visits30"]]) {
    withPlans(({ key, made }) => ({ pest_quarterly: { made: { ...made, visits, noProducts: 0, noTime: 0 } }, pest_bimonthly: { made: null }, "Pest Control Service": { made: null } })[key]);
    const { unmount } = show();
    const pest = await rowOf("Recurring", "Pest");
    expect(pest.textContent).toBe("Pest78%63%");
    fireEvent.click(pest);
    expect(pest.parentElement).toHaveTextContent(says);
    unmount();
  }
});

it("shows no margin, and no shortfall, where a cost is on none of the visits", async () => {
  for (const [part, says] of [["noProducts", "No products"], ["noTime", "No time"]]) {
    withPlans(({ key, made }) => key === "rodent_trapping" && { made: { ...made, [part]: 8 } });
    const { unmount } = show();
    const row = await rowOf("One-time", "Rodent trapping");
    expect(row.textContent).toBe(`Rodent trapping81%${says}`);
    expect(within(row).getByText(says)).toHaveClass("text-alert-fg");
    unmount();
  }
});

it("lets no service with few visits lead the chart", async () => {
  withPlans(({ key, made }) => key === "pest_quarterly" && { made: { ...made, visits: 15, noProducts: 0, noTime: 0 } });
  show();
  await rowOf("Recurring", "Pest");
  expect(screen.queryByText(/below target/)).not.toBeInTheDocument();
});

it("gives each one-time lawn treatment a row of its own, also with no visits", async () => {
  const made = { ...fixture.planned[2].made, visits: 2 };
  const line = (name, over) => ({ key: name, of: `One-time lawn ${name}`, name: `One-time lawn ${name}`, heading: "One-time", should: fixture.planned[2].should, made, ...over });
  adminFetch.mockImplementation(() => answer({ ...fixture, planned: [line("weed control"), line("fertilization", { made: null }), line("pest control", { made: null }), line("fungus control", { made: null })] }));
  show();
  const weeds = await rowOf("One-time", "Lawn weed control");
  const names = within(weeds.closest("section")).getAllByRole("button").map((button) => button.textContent.match(/^Lawn (fertilization|fungus control|pest control|weed control)/)[1]);
  expect(names).toEqual(["fertilization", "fungus control", "pest control", "weed control"]);
  expect(screen.queryByRole("button", { name: /^No visits/ })).not.toBeInTheDocument();
});

it("gives a service with one line no second tap", async () => {
  show();
  const mosquito = await rowOf("Recurring", "Mosquito");
  fireEvent.click(mosquito);
  expect(mosquito.parentElement).toHaveTextContent("Average visitTargetActualRevenue$108.00");
  expect(within(mosquito.parentElement).getAllByRole("button")).toHaveLength(1);
});

const one = (service) => [service, { ...fixture.planned[1], made: null }]; // a row opens to lines only when it has two
const withPlans = (change) => adminFetch.mockImplementation(() => answer({ ...fixture, planned: fixture.planned.map((service) => ({ ...service, ...change(service) })) }));

it("says which plan has no target, and is then of every visit", async () => {
  withPlans(({ key }) => key === "pest_bimonthly" && { should: undefined, waiting: "No product list" });
  show();
  const pest = await rowOf("Recurring", "Pest");
  expect(pest.textContent).toBe("PestBi-monthly: No product listNo target58%");
  fireEvent.click(pest);
  expect(pest.parentElement).toHaveTextContent("Visits53");
});

it("leaves a plan with no visits and no target out of the total", async () => {
  withPlans(({ key }) => key === "pest_bimonthly" && { should: undefined, waiting: "No product list", made: null });
  show();
  expect((await rowOf("Recurring", "Pest")).textContent).toBe("Pest78%63%");
});

it("leaves the target to each plan where nobody had any of them", async () => {
  adminFetch.mockImplementation(() => answer({ ...fixture, planned: fixture.planned.map((line) => (line.of === "Recurring pest" ? { ...line, made: null } : line)) }));
  show();
  expect((await rowOf("Recurring", "Pest")).textContent).toBe("PestNo visits");
});

it("ranks no service that a third of its visits have no products or time for", async () => {
  const lose = (part) => fixture.planned.map((service) => (service.key === "lawn_12" ? { ...service, made: { ...service.made, [part]: 7 }, planned: { ...service.planned, [part]: 7 } } : service));
  for (const [part, what] of [["noProducts", "products"], ["noTime", "time"]]) {
    adminFetch.mockImplementation(() => answer({ ...fixture, planned: lose(part) }));
    const { unmount } = show();
    expect(within(await rowOf("Recurring", "Lawn")).getByText(`7 of 17 without ${what}`)).toHaveClass("text-alert-fg");
    expect(screen.getByText("Recurring pest is $1,517 below target")).toBeInTheDocument();
    unmount();
  }
});

it("shows a two-visit job by the job, and opens it by the visit", async () => {
  const [pest] = fixture.planned;
  adminFetch.mockImplementation(() => answer({ ...fixture, planned: one({ ...pest, trips: 2, size: "2 visits" }) }));
  show();
  const row = await plan("Pest", /^Quarterly/);
  fireEvent.click(row);
  expect(row.parentElement).toHaveTextContent("Target: $220, 2 visitsVisits40Average visitTargetActualRevenue$110.00$100.00");
  expect(screen.getByText("5 of 40 visits billed $0")).not.toHaveClass("text-alert-fg");
});

it("opens a service to both costs, its free visits and what its records miss", async () => {
  show();
  const pest = await plan("Pest", /^Quarterly/);
  fireEvent.click(pest);
  expect(pest.parentElement).toHaveTextContent("Visits40Average visitTargetActualRevenue$110.00$100.005 of 40 visits billed $0Time on site30 min28 min31 of 40 estimated2 of 40 without timeLabor$17.50$16.33Drive time10 min24 minDriving$5.83$14.00Products$1.00$7.006 of 40 without productsContribution profit$85.67$62.67Sample spray1.25 fl oz$1.00");
  expect(screen.getByText("5 of 40 visits billed $0")).toHaveClass("text-alert-fg");
  expect(screen.getByText("31 of 40 estimated")).not.toHaveClass("text-alert-fg");
  expect(screen.getByText("6 of 40 without products")).not.toHaveClass("text-alert-fg");
});

it("has Target, Actual, the shortfall and the visits all of the same visits", async () => {
  const lawn = fixture.planned.find(({ key }) => key === "lawn_12");
  const basis = (kept) => ({ ...lawn.made, price: 100, labor: 0, drive: 0, products: 100 - kept, other: 0, kept, marginPct: kept });
  const of = (kept) => ({ ...lawn, should: basis(50), made: { ...basis(14), visits: 40, noGoal: 36 }, planned: { ...basis(kept), visits: 4, noGoal: 0 } });
  const other = { ...lawn, key: "lawn_9", name: "9 a year", should: basis(80), made: { ...basis(70), visits: 12, noGoal: 0 }, planned: { ...basis(70), visits: 12, noGoal: 0 } };
  const shown = async (services) => {
    adminFetch.mockImplementation(() => answer({ ...fixture, planned: services }));
    show();
    const row = await rowOf("Recurring", "Lawn");
    fireEvent.click(row);
    const text = row.parentElement.textContent;
    cleanup();
    return text;
  };
  expect(await shown([of(50)])).toMatch(/^Lawn50%50%.*Visits, low volume436 more without a lawn size or plan/);
  expect(await shown([of(40)])).toMatch(/^Lawn50%40%.*Shortfall, \$40/);
  // With its other plan: 4 visits at 50 and 12 at 80 should keep 73%. They kept 63%, $40 and $120 short.
  expect(await shown([of(40), other])).toMatch(/^Lawn73%63%.*Shortfall, \$160.*Visits, low volume1636 more without a lawn size or plan9 a year80%70%12 a year50%40%$/);
  // No visit of the plan has a lawn size: no target on it, and all 40 are on its own line.
  expect(await shown([{ ...of(40), planned: null }, other])).toMatch(/^Lawn80%70%.*Shortfall, \$120.*Visits, low volume1240 more without a target9 a year80%70%12 a yearNo target14%$/);
});

it("has every visit in Actual when the service has no target, for each way it can lose it", async () => {
  const lawn = fixture.planned.find(({ key }) => key === "lawn_12");
  const basis = (kept, visits) => ({ ...lawn.made, visits, noProducts: 0, noTime: 0, noGoal: 0, price: 100, labor: 0, drive: 0, products: 100 - kept, other: 0, kept, marginPct: kept });
  // 40 visits kept 20%. The 4 of them with a lawn size kept 60%.
  const partly = { ...lawn, should: basis(70, 4), made: basis(20, 40), planned: basis(60, 4) };
  const unsized = { ...partly, planned: null };
  const waiting = { ...lawn, key: "lawn_9", name: "9 a year", should: undefined, waiting: "No price for Sample spray", made: basis(40, 10), planned: undefined };
  const noPlan = { key: "Lawn Care", of: "Recurring lawn", name: "Lawn care", heading: "Recurring", noPlan: true, made: basis(40, 10) };
  const shown = async (services) => {
    adminFetch.mockImplementation(() => answer({ ...fixture, planned: services }));
    show();
    const row = await rowOf("Recurring", "Lawn");
    fireEvent.click(row);
    const text = row.parentElement.textContent;
    cleanup();
    return text;
  };
  // 40 at 20% and 10 at 40% are 24% of all 50, never 54% of 14.
  expect(await shown([partly, waiting])).toMatch(/^LawnNo target24%Visits50(?!\d* more)/);
  expect(await shown([unsized, waiting])).toMatch(/No target24%Visits50(?!\d* more)/);
  expect(await shown([unsized, noPlan])).toMatch(/^LawnNo target24%Visits50(?!\d* more)/);
  expect(await shown([unsized])).toMatch(/^LawnNo target20%Visits40(?!\d* more)/);
});

it("says on the service how many visits Actual leaves out, and once when they are all of one plan", async () => {
  const lawn = fixture.planned.find(({ key }) => key === "lawn_12");
  const nine = { ...lawn, key: "lawn_9", name: "9 a year", made: { ...lawn.made, visits: 12, noGoal: 0 }, planned: undefined };
  const noPlan = { key: "Lawn Care", of: "Recurring lawn", name: "Lawn care", heading: "Recurring", noPlan: true, made: { ...lawn.made, visits: 5 } };
  const opened = async (services) => {
    adminFetch.mockImplementation(() => answer({ ...fixture, planned: services }));
    show();
    const row = await rowOf("Recurring", "Lawn");
    fireEvent.click(row);
    fireEvent.click(screen.getByRole("button", { name: /^12 a year/ }));
    const said = row.parentElement.textContent.match(/\d+ more without a (lawn size or plan|target)/g);
    cleanup();
    return said;
  };
  expect(await opened([lawn, nine])).toEqual([expect.stringMatching(/3 more without a lawn size or plan$/)]);
  expect(await opened([lawn, nine, noPlan])).toEqual([expect.stringMatching(/8 more without a target$/), expect.stringMatching(/3 more without a lawn size or plan$/)]);
});

it("ranks the chart by dollars below target, not by points", async () => {
  const [pest] = fixture.planned;
  const basis = (kept, visits) => ({ ...pest.made, visits, noProducts: 0, noTime: 0, other: 0, price: 100, labor: 0, drive: 0, products: 100 - kept, kept, marginPct: kept });
  const line = (of, kept, visits) => ({ ...pest, key: of, of, name: of, should: basis(60), made: basis(kept, visits) });
  adminFetch.mockImplementation(() => answer({ ...fixture, planned: [line("Recurring lawn", 30, 40), line("Recurring pest", 50, 400)] }));
  show();
  // Lawn is 30 points and $1,200 under; Pest is 10 points and $4,000 under.
  const headline = await screen.findByText("Recurring pest is $4,000 below target");
  expect(headline.closest("figure")).toHaveTextContent("Recurring pest is $4,000 below target3 monthsRecurring pest$4,000Recurring lawn$1,200");
});

it("puts a month that lost money first in the charts", async () => {
  const say = () => within(screen.getByRole("group", { name: "Margins" })).getAllByRole("figure").map((chart) => chart.querySelector("strong").textContent);
  show();
  await rowOf("Recurring", "Pest");
  expect(say()).toEqual(["Recurring pest is $1,517 below target", "November earned $1,600 after office overhead"]);
  cleanup();
  adminFetch.mockImplementation(() => answer({ ...fixture, office: { ...fixture.office, buyer: { kept: 700, after: -300 } } }));
  show();
  await rowOf("Recurring", "Pest");
  expect(say()).toEqual(["November lost $300 after office overhead", "Recurring pest is $1,517 below target"]);
});

it("shows the free returns a service caused, with their cost a visit", async () => {
  const [pest] = fixture.planned;
  adminFetch.mockImplementation(() => answer({ ...fixture, planned: [{ ...pest, made: { ...pest.made, returns: 3, returnsCost: 1.35 } }] }));
  show();
  const row = await rowOf("Recurring", "Pest");
  fireEvent.click(row);
  expect(row.parentElement).toHaveTextContent("3 callbacks$1.35Contribution profit");
});

it("opens a lawn plan to its months, the lowest in the headline", async () => {
  show();
  const lawn = await rowOf("Recurring", "Lawn");
  fireEvent.click(lawn);
  expect(screen.getByText("October has the lowest target, 37%")).toBeInTheDocument();
  expect(screen.getByText("Target margin by month, 8,545 sq ft lawn")).toBeInTheDocument();
  expect(lawn.parentElement).toHaveTextContent("Visits, low volume173 more without a lawn size or plan");
  expect(lawn.parentElement).toHaveTextContent("JanuarySample-TECH, Sample Spot$10.00, 39 min");
  expect(screen.getAllByText("37%").at(-1)).toHaveClass("text-alert-fg");
});

it("opens the free visits to their costs", async () => {
  show();
  const free = await screen.findByRole("button", { name: /^Callbacks, cause unknown/ });
  expect(free).toHaveTextContent("Callbacks, cause unknown12 visits5 of 12 without products$130$240");
  fireEvent.click(free);
  expect(screen.getByText("4 hours on the job")).toBeInTheDocument();
  expect(free.parentElement).toHaveTextContent("Driving10 minutes a trip$70$70");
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
  fireEvent.click(await screen.findByRole("button", { name: /^Callbacks, cause unknown/ }));
  expect(screen.getByText("$30.00 for 50 lb, out of date, checked Dec 2")).toHaveClass("text-alert-fg");
  expect(screen.getByRole("link", { name: /Sample spray/ })).toHaveTextContent("No price");
  expect(screen.getByText("4 of 10 uses cost $0")).toHaveClass("text-alert-fg");
  expect(screen.getByRole("link", { name: /Sample spray/ })).toHaveAttribute("href", "/admin/inventory?tab=products&productId=sample-spray");
  expect(screen.getAllByText("Where the costs come from")[0].closest("div").parentElement).not.toHaveTextContent("Missing");
});

it("shows the five costliest products of the free visits, then the rest on Load", async () => {
  freeWith(undefined, Array.from({ length: 7 }, (_, i) => ({ ...fixture.services[1].productLines[0], id: `p${i}`, name: `Sample feed ${i}` })));
  fireEvent.click(await screen.findByRole("button", { name: /^Callbacks, cause unknown/ }));
  expect(screen.getAllByRole("link", { name: /Sample feed/ })).toHaveLength(5);
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  expect(screen.getAllByRole("link", { name: /Sample feed/ })).toHaveLength(7);
});

it("opens a month of the free visits to its own costs and products", async () => {
  freeWith();
  fireEvent.click(await screen.findByRole("button", { name: /^Callbacks, cause unknown/ }));
  const month = screen.getByRole("button", { name: /^December ?10 visits/ });
  expect(screen.queryByText("8 of 10 trips tracked")).not.toBeInTheDocument();
  fireEvent.click(month);
  expect(screen.getByText("8 of 10 trips tracked")).toBeInTheDocument();
  expect(screen.getByText("200 lb")).toBeInTheDocument();
});

it("says Billed $0 where enough visits billed nothing", async () => {
  const [pest] = fixture.planned;
  adminFetch.mockImplementation(() => answer({ ...fixture, planned: one({ ...pest, items: [{ ...pest.items[0], unit: null }], made: { ...pest.made, price: 0, unbilled: 40, marginPct: null } }) }));
  show();
  const row = await plan("Pest", /^Quarterly/);
  expect(row).toHaveTextContent("Billed $0");
  fireEvent.click(row);
  expect(screen.getByText("1.25")).toBeInTheDocument();
});

it("reads three months, and twelve when asked", async () => {
  show();
  await screen.findByRole("group", { name: "Contribution margin" });
  expect(adminFetch).toHaveBeenLastCalledWith("/admin/job-costs/margins?months=3");
  fireEvent.change(screen.getByLabelText("Time"), { target: { value: "12" } });
  await waitFor(() => expect(adminFetch).toHaveBeenLastCalledWith("/admin/job-costs/margins?months=12"));
});

it("takes the office overhead off one month", async () => {
  show();
  expect(await screen.findByText("November earned $1,600 after office overhead")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("shows what the ads cost under the services, and each platform on a tap", async () => {
  show();
  const ads = await screen.findByRole("button", { name: /^Ads/ });
  expect(ads).toHaveTextContent("Ads2% of revenue$300");
  fireEvent.click(ads);
  expect(screen.getByText("Google Ads").parentElement).toHaveTextContent("$115.30");
  expect(screen.getByText("Google Local Services").parentElement).toHaveTextContent("$184.70");
});

it("leaves out ads that cost nothing and free visits nobody had", async () => {
  show();
  await rowOf("Recurring", "Lawn");
  expect(screen.queryByText("Free assessments")).not.toBeInTheDocument();
  cleanup();
  adminFetch.mockImplementation(() => answer({ ...fixture, ads: [], free: fixture.free.filter(({ visits }) => !visits) }));
  show();
  await rowOf("Recurring", "Lawn");
  expect(screen.queryByText("Ads")).not.toBeInTheDocument();
  expect(screen.queryByText("Callbacks and assessments")).not.toBeInTheDocument();
});

it("shows empty paid time once the server counts it, and never $0 for hours nobody clocked", async () => {
  const { unmount } = show();
  await screen.findByRole("group", { name: "Contribution margin" });
  expect(screen.queryByText("Empty paid time")).not.toBeInTheDocument();
  unmount();
  for (const [emptyTime, says] of [[{ reason: "No clocked hours yet" }, "Empty paid timeNo clocked hours yetNot known"], [{ paidHours: 160, emptyHours: 24, cost: 826.4 }, "Empty paid time24 of 160 paid hours$826"]]) {
    adminFetch.mockImplementation(() => answer({ ...fixture, emptyTime }));
    const shown = show();
    expect((await screen.findByRole("group", { name: "Empty paid time" })).textContent).toBe(says);
    shown.unmount();
  }
});

it("shows gas and van upkeep a mile beside the cost card, and says when the miles began", async () => {
  const van = { since: null, miles: 5000, gas: 1250, upkeep: 300, target: { gas: 0.26, upkeep: 0.07 } };
  const textOf = async (sent) => {
    adminFetch.mockImplementation(() => answer({ ...fixture, buyerRate: 45, van: sent }));
    const shown = show();
    const row = await screen.findByRole("group", { name: "Gas and van upkeep" });
    const closed = row.textContent;
    fireEvent.click(within(row).getByRole("button"));
    const open = row.textContent;
    shown.unmount();
    return [closed, open];
  };
  expect(await textOf(van)).toEqual([
    "Gas and van upkeepAlready in the $45 hour$1,550",
    "Gas and van upkeep$1,550A mile, over 5,000 milesTargetActualGas26.0¢25.0¢Upkeep7.0¢6.0¢Total33.0¢31.0¢",
  ]);
  const [closed, open] = await textOf({ ...van, since: "2026-05-16", target: null });
  expect(closed).toContain("Since May 16. Already in the $45 hour");
  expect(open).toContain("over 5,000 miles since May 16TargetActualGas–25.0¢");
  expect((await textOf({ ...van, miles: 0, target: null }))[1]).toContain("No miles loggedTargetActualGas––");
  adminFetch.mockImplementation(() => answer({ ...fixture, van: { ...van, miles: 0, gas: 0, upkeep: 0, target: null } }));
  show();
  await rowOf("Recurring", "Lawn");
  expect(screen.queryByText("Gas and van upkeep")).not.toBeInTheDocument();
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
  expect(await screen.findByRole("group", { name: "Contribution margin" })).toBeInTheDocument();
  expect(screen.queryByText("The margins did not load.")).not.toBeInTheDocument();
});

it("waits for a price that is still being saved", async () => {
  let saved;
  show({ current: new Promise((resolve) => { saved = resolve; }) });
  await Promise.resolve();
  expect(adminFetch).not.toHaveBeenCalled();
  saved();
  expect(await screen.findByRole("group", { name: "Contribution margin" })).toBeInTheDocument();
});

it("says how many finished visits it leaves out, and nothing when there are none", async () => {
  adminFetch.mockImplementation(() => answer({ ...fixture, leftOut: 2 }));
  const { unmount } = show();
  expect(await screen.findByText("2 finished visits without costs are not counted here.")).toBeInTheDocument();
  unmount();
  adminFetch.mockImplementation(() => answer({ ...fixture, leftOut: 0 }));
  show();
  await rowOf("Recurring", "Lawn");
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
