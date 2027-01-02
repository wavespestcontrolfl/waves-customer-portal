// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixture from "./real-margins.fixture.json";

const adminFetch = vi.fn();
vi.mock("../../lib/adminFetch", () => ({ adminFetch: (...args) => adminFetch(...args) }));
vi.mock("../../components/ProductPhoto", () => ({ BesideProductPhoto: ({ children }) => <span>{children}</span>, ProductPhotoById: () => null }));

import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";
import RealMargins from "./RealMargins";
import { monthProduct, plannedProduct, shortProduct } from "./margin-heads";

const answer = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });
const show = (lastPriceRequest = { current: Promise.resolve() }) => render(<MemoryRouter><RealMargins lastPriceRequest={lastPriceRequest} /></MemoryRouter>);

/** Opens the service, then finds the plan inside it. */
const plan = async (service, name) => {
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${service}`) }));
  return screen.getByRole("button", { name });
};

afterEach(() => { cleanup(); localStorage.clear(); _resetAdminReadCacheForTests(); });
beforeEach(() => { adminFetch.mockReset(); adminFetch.mockImplementation(() => answer(fixture)); });

it("has one row for every service, the largest shortfall first, then the jobs with no goal, then those with no visits", async () => {
  show();
  const list = within(await screen.findByRole("group", { name: "Margin before office" }));
  // Pest: 50 of its 53 visits have a goal. $4,118.50 of $5,300 should stay, and $2,601.80 of $4,500 did.
  expect(list.getAllByRole("button").map((button) => button.textContent)).toEqual([
    "Pest53 visits, $1,517 short78%58%", "Lawn20 visits, $600 short49%25%Few visits", "Rodent trapping8 visits, $265 short81%72%Few visits",
    "Mosquito3 visits, $183 short1 of 3 without products75%25%Few visits", "One-time pest12 visits, $176 short89%87%Few visits", "Rodent bait stations4 visits, $68 short78%67%Few visits",
    "Slab pre-treat2 visits, $420 keptNo goal70%Few visits", "No visits3 services"]);
  expect(list.getAllByText("25%")[0]).toHaveClass("text-alert-fg");
  expect(list.getByText("49%")).not.toHaveClass("text-alert-fg");
});

it("opens No visits to the services nobody had, with the goal of each that has one", async () => {
  show();
  const idle = await screen.findByRole("button", { name: /^No visits/ });
  expect(screen.queryByText("Trenching")).not.toBeInTheDocument();
  fireEvent.click(idle);
  expect(idle.parentElement).toHaveTextContent("No visitsBee and waspNo product listNo goalFlea81%TrenchingNo goal");
  expect(screen.getByText("No product list")).toHaveClass("text-alert-fg");
  expect(screen.queryByRole("button", { name: /Trenching|Bee and wasp/ })).not.toBeInTheDocument();
});

it("puts a service that met its goal before one with no goal, whatever they kept", async () => {
  withPlans(({ key, should, made }) => key === "rodent_bait" && { made: { ...made, kept: should.kept, marginPct: 78 } });
  show();
  const names = within(await screen.findByRole("group", { name: "Margin before office" })).getAllByRole("button").map((button) => button.textContent);
  expect(names.slice(-3)).toEqual(["Rodent bait stations4 visits78%78%Few visits", "Slab pre-treat2 visits, $420 keptNo goal70%Few visits", "No visits3 services"]);
});

it("shows a goal by itself as soon as the server has one", async () => {
  withPlans(({ key }) => key.startsWith("Slab") && { should: fixture.planned[0].should });
  show();
  expect((await screen.findByRole("button", { name: /^Slab pre-treat/ })).textContent).toBe("Slab pre-treat2 visits78%70%Few visits");
});

it("opens Pest to where its shortfall comes from, then its plans with their own, and no one-time job", async () => {
  show();
  const pest = await screen.findByRole("button", { name: /^Pest/ });
  fireEvent.click(pest);
  // 40 visits at $23 and 10 at $59.67 under the goal. The parts add up to it. The 3 with no plan named are in neither.
  expect(pest.parentElement).toHaveTextContent("Pest78%58%Bills are $800 under the goalWhat makes up the $1,517Price$800Driving$409Products$300Other costs$20Time on site-$12Quarterly$110, 40 visits, $920 short78%63%Bi-monthly$90, 10 visits, $597 short77%19%Few visitsPest control3 visits, $201 keptNo goal67%Few visits");
  expect(pest.parentElement).not.toHaveTextContent("One-time");
});

it("shows a shortfall of a dollar made of parts worth less, with no reason", async () => {
  const should = { price: 100, minutes: 2, labor: 1, driveMinutes: 2, drive: 1, products: 1, kept: 97, marginPct: 97 };
  const made = { visits: 10, unbilled: 0, noProducts: 0, noTime: 0, other: 0, price: 99.98, minutes: 2, labor: 1.02, driveMinutes: 2, drive: 1.02, products: 1, kept: 96.94, marginPct: 96.96 };
  withPlans(({ key }) => ({ pest_quarterly: { should, made }, pest_bimonthly: { made: null }, "Pest Control Service": { made: null } })[key]);
  show();
  const pest = await screen.findByRole("button", { name: /^Pest/ });
  expect(pest).toHaveTextContent("Pest10 visits, $1 short97%97%");
  fireEvent.click(pest);
  expect(screen.queryByText(/What makes up/)).not.toBeInTheDocument();
});

it("shows what was made however few the visits, and says under 30 that they are few", async () => {
  for (const [visits, says] of [[1, "63%Few visits"], [29, "63%Few visits"], [30, "63%"]]) {
    withPlans(({ key, made }) => ({ pest_quarterly: { made: { ...made, visits, noProducts: 0, noTime: 0 } }, pest_bimonthly: { made: null }, "Pest Control Service": { made: null } })[key]);
    const { unmount } = show();
    expect((await screen.findByRole("button", { name: /^Pest/ })).textContent).toBe(`Pest${visits} visit${visits > 1 ? "s" : ""}, $${visits * 23} short78%${says}`);
    unmount();
  }
});

it("shows no margin, and no shortfall, where a cost is on none of the visits", async () => {
  for (const [part, says] of [["noProducts", "No products"], ["noTime", "No time"]]) {
    withPlans(({ key, made }) => key === "rodent_trapping" && { made: { ...made, [part]: 8 } });
    const { unmount } = show();
    const row = await screen.findByRole("button", { name: /^Rodent trapping/ });
    expect(row.textContent).toBe(`Rodent trapping8 visits81%${says}Few visits`);
    expect(within(row).getByText(says)).toHaveClass("text-alert-fg");
    unmount();
  }
});

it("lets no service with few visits lead the chart", async () => {
  withPlans(({ key, made }) => key === "pest_quarterly" && { made: { ...made, visits: 15, noProducts: 0, noTime: 0 } });
  show();
  await screen.findByRole("button", { name: /^Pest/ });
  expect(screen.queryByText(/and should keep/)).not.toBeInTheDocument();
});

it("gives a service with one line no second tap", async () => {
  show();
  const mosquito = await screen.findByRole("button", { name: /^Mosquito/ });
  fireEvent.click(mosquito);
  expect(mosquito.parentElement).toHaveTextContent("Price$108.00");
  expect(screen.queryByRole("region")).not.toBeInTheDocument();
});

const one = (service) => [service, { ...fixture.planned[1], made: null }]; // a row opens to lines only when it has two
const withPlans = (change) => adminFetch.mockImplementation(() => answer({ ...fixture, planned: fixture.planned.map((service) => ({ ...service, ...change(service) })) }));

it("says which plan has no goal when its visits are in the total", async () => {
  withPlans(({ key }) => key === "pest_bimonthly" && { should: undefined, waiting: "No product list" });
  show();
  expect((await screen.findByRole("button", { name: /^Pest/ })).textContent).toBe("Pest53 visits, $2,803 keptBi-monthly: No product listNo goal58%");
});

it("leaves a plan with no visits and no goal out of the total", async () => {
  withPlans(({ key }) => key === "pest_bimonthly" && { should: undefined, waiting: "No product list", made: null });
  show();
  expect((await screen.findByRole("button", { name: /^Pest/ })).textContent).toBe("Pest43 visits, $920 short78%63%");
});

it("ranks no service that a third of its visits have no products or time for", async () => {
  const lose = (part) => fixture.planned.map((service) => (service.key === "lawn_12" ? { ...service, made: { ...service.made, [part]: 7 } } : service));
  for (const [part, what] of [["noProducts", "products"], ["noTime", "time"]]) {
    adminFetch.mockImplementation(() => answer({ ...fixture, planned: lose(part) }));
    const { unmount } = show();
    fireEvent.click(await screen.findByRole("button", { name: /^Lawn/ }));
    expect(screen.getByText(`7 of 20 without ${what}`)).toHaveClass("text-alert-fg");
    expect(screen.getByText("Pest keeps 58% and should keep 78%")).toBeInTheDocument();
    unmount();
  }
});

it("shows a two-visit job by the job, and opens it by the visit", async () => {
  const [pest] = fixture.planned;
  adminFetch.mockImplementation(() => answer({ ...fixture, planned: one({ ...pest, trips: 2, size: "2 visits" }) }));
  show();
  const row = await plan("Pest", /^Quarterly/);
  fireEvent.click(row);
  expect(row.parentElement).toHaveTextContent("Goal: $220, 2 visitsPrice a visit$110.00$100.00");
  expect(screen.getByText("5 of 40 visits billed $0")).not.toHaveClass("text-alert-fg");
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

it("counts a shortfall over the lawn visits that have a goal, and no others", async () => {
  const lawn = fixture.planned.find(({ key }) => key === "lawn_12");
  const basis = (kept) => ({ ...lawn.made, price: 100, labor: 0, drive: 0, products: 100 - kept, kept, marginPct: kept });
  const of = (kept) => ({ ...lawn, should: basis(50), made: { ...basis(14), visits: 40, noGoal: 36 }, planned: { ...basis(kept), visits: 4 } });
  const other = { ...lawn, key: "lawn_9", name: "9 visits", should: basis(80), made: { ...basis(70), visits: 12 }, planned: { ...basis(70), visits: 12 } };
  const shown = async (services) => {
    adminFetch.mockImplementation(() => answer({ ...fixture, planned: services }));
    show();
    const text = (await screen.findByRole("button", { name: /^Lawn/ })).textContent;
    cleanup();
    return text;
  };
  expect(await shown([of(50)])).toContain("40 visits50%14%");
  expect(await shown([of(40)])).toContain("40 visits, $40 short50%14%");
  // With its other plan: 4 visits at 50 and 12 at 80 should keep 73%, and fell $40 and $120 short.
  expect(await shown([of(40), other])).toContain("52 visits, $160 short73%27%");
  expect(await shown([{ ...of(40), planned: null }, other])).toContain("52 visits, $120 short80%27%");
});

it("says in the headline what the row says, with visits that have no goal among them", async () => {
  const lawn = fixture.planned.find(({ key }) => key === "lawn_12");
  const basis = (kept) => ({ ...lawn.made, price: 100, labor: 0, drive: 0, products: 100 - kept, kept, marginPct: kept });
  const services = [{ ...lawn, should: basis(53), made: { ...basis(31), visits: 55, noGoal: 15 }, planned: { ...basis(33), visits: 40 } }];
  adminFetch.mockImplementation(() => answer({ ...fixture, planned: services }));
  show();
  expect((await screen.findByRole("button", { name: /^Lawn/ })).textContent).toContain("55 visits, $800 short53%31%");
  const slide = screen.getByText("Lawn keeps 31% and should keep 53%").closest("section, figure, article, div");
  expect(screen.getByText("Margin points under plan")).toBeInTheDocument();
  expect(slide.parentElement.textContent).toMatch(/Lawn22/);
});

it("shows the free returns a service caused, with their cost a visit", async () => {
  const [pest] = fixture.planned;
  adminFetch.mockImplementation(() => answer({ ...fixture, planned: [{ ...pest, made: { ...pest.made, returns: 3, returnsCost: 1.35 } }] }));
  show();
  const row = await screen.findByRole("button", { name: /^Pest/ });
  fireEvent.click(row);
  expect(row.parentElement).toHaveTextContent("3 free returns$1.35Kept");
});

it("opens a lawn plan to its months, the lowest in the headline", async () => {
  show();
  const lawn = await screen.findByRole("button", { name: /^Lawn/ });
  fireEvent.click(lawn);
  expect(screen.getByText("October should keep the least, 37%")).toBeInTheDocument();
  expect(screen.getByText("Planned margin by month, 8,545 sq ft lawn")).toBeInTheDocument();
  expect(lawn.parentElement).toHaveTextContent("3 of 20 without a lawn size or plan, not in Should");
  expect(lawn.parentElement).toHaveTextContent("JanuarySample-TECH, Sample Spot$10.00, 39 min");
  expect(screen.getAllByText("37%").at(-1)).toHaveClass("text-alert-fg");
});

it("opens the free visits to their costs", async () => {
  show();
  const free = await screen.findByRole("button", { name: /^Returns, cause unknown/ });
  expect(free).toHaveTextContent("Returns, cause unknown12 visits5 of 12 without products$130$240");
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
  fireEvent.click(await screen.findByRole("button", { name: /^Returns, cause unknown/ }));
  expect(screen.getByText("$30.00 for 50 lb, out of date, checked Dec 2")).toHaveClass("text-alert-fg");
  expect(screen.getByRole("link", { name: /Sample spray/ })).toHaveTextContent("No price");
  expect(screen.getByText("4 of 10 uses cost $0")).toHaveClass("text-alert-fg");
  expect(screen.getByRole("link", { name: /Sample spray/ })).toHaveAttribute("href", "/admin/inventory?tab=products&productId=sample-spray");
  expect(screen.getAllByText("Where the costs come from")[0].closest("div").parentElement).not.toHaveTextContent("Missing");
});

it("shows the five costliest products of the free visits, then the rest on Load", async () => {
  freeWith(undefined, Array.from({ length: 7 }, (_, i) => ({ ...fixture.services[1].productLines[0], id: `p${i}`, name: `Sample feed ${i}` })));
  fireEvent.click(await screen.findByRole("button", { name: /^Returns, cause unknown/ }));
  expect(screen.getAllByRole("link", { name: /Sample feed/ })).toHaveLength(5);
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  expect(screen.getAllByRole("link", { name: /Sample feed/ })).toHaveLength(7);
});

it("opens a month of the free visits to its own costs and products", async () => {
  freeWith();
  fireEvent.click(await screen.findByRole("button", { name: /^Returns, cause unknown/ }));
  const month = screen.getByRole("button", { name: /^December ?10 visits/ });
  expect(screen.queryByText("8 of 10 trips tracked")).not.toBeInTheDocument();
  fireEvent.click(month);
  expect(screen.getByText("8 of 10 trips tracked")).toBeInTheDocument();
  expect(screen.getByText("200 lb")).toBeInTheDocument();
});

it("says No bill, not Few visits, where enough visits billed nothing", async () => {
  const [pest] = fixture.planned;
  adminFetch.mockImplementation(() => answer({ ...fixture, planned: one({ ...pest, items: [{ ...pest.items[0], unit: null }], made: { ...pest.made, price: 0, unbilled: 40, marginPct: null } }) }));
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

it("keeps the old figures under their own period's name until the new ones are in", async () => {
  show();
  await screen.findByText("Pest keeps 58% and should keep 78%");
  const twelve = Promise.withResolvers();
  adminFetch.mockImplementation(() => twelve.promise);
  fireEvent.change(screen.getByLabelText("Time"), { target: { value: "12" } });
  await waitFor(() => expect(adminFetch).toHaveBeenLastCalledWith("/admin/job-costs/margins?months=12"));
  expect(screen.getByLabelText("Time")).toHaveDisplayValue("3 months");
  expect(screen.getByText("Pest keeps 58% and should keep 78%").closest("[aria-busy]")).toHaveAttribute("aria-busy", "true");
  twelve.resolve(await answer({ ...fixture, leftOut: 7 }));
  expect(await screen.findByText(/^7 finished visits without costs/)).toBeInTheDocument();
  expect(screen.getByLabelText("Time")).toHaveDisplayValue("12 months");
});

it("opens with the last copy of its period, and holds the room of the page before there is one", async () => {
  localStorage.setItem("waves_admin_token", "synthetic");
  const first = show();
  expect(first.container.querySelectorAll("[aria-hidden=true] > .h-\\[73px\\]").length).toBeGreaterThan(10);
  await screen.findByText("Pest keeps 58% and should keep 78%");
  first.unmount();
  adminFetch.mockImplementation(() => new Promise(() => {}));
  show();
  expect(screen.getByText("Pest keeps 58% and should keep 78%")).toBeInTheDocument();
  expect(screen.queryByText("Loading margins…")).not.toBeInTheDocument();
});

it("shows no figure of another period when the one asked for does not load", async () => {
  show();
  await screen.findByText("Pest keeps 58% and should keep 78%");
  adminFetch.mockImplementation(() => answer({}, false));
  fireEvent.change(screen.getByLabelText("Time"), { target: { value: "12" } });
  expect(await screen.findByText("The margins did not load.")).toBeInTheDocument();
  expect(screen.getByLabelText("Time")).toHaveDisplayValue("12 months");
  expect(screen.queryByText("Pest keeps 58% and should keep 78%")).not.toBeInTheDocument();
  adminFetch.mockImplementation(() => answer(fixture));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Pest keeps 58% and should keep 78%")).toBeInTheDocument();
});

it("names the largest gap under plan and takes the office bills off one month", async () => {
  show();
  expect(await screen.findByText("Pest keeps 58% and should keep 78%")).toBeInTheDocument();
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
