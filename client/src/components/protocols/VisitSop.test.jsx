// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import VisitSopButtons, { VisitSopSheet } from "./VisitSop";
import SopStepReports from "./SopStepReports";
import { forgetProductPhotos } from "../../lib/productPhotos";

const sop = {
  available: true, revision: "1a2b3c4d5e", products: [], safetyRules: ["Wear gloves"], primaryLines: ["Knock on the door", "Treat the outside"], secondaryLines: [], notes: [],
  service: { id: "s1", name: "Fixture Pest Service", month: null, visitTitle: "Fixture Pest Service", pdfUrl: "/api/admin/protocols/programs?serviceId=s1&pdf=1" },
  labels: { sections: ["Safety", "Steps", "If needed", "Notes"], notice: "Fixture notice" },
};
const answer = (body, ok = true, status = 200) => ({ ok, status, json: async () => body, headers: new Headers() });
const calls = (fetchMock) => fetchMock.mock.calls.map(([url, init]) => [String(url).replace(/^.*\/admin/, "/admin"), init?.method || "GET"]);
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("SOP on the visit", () => {
  function open(respond, photos = answer({ photos: [] })) {
    const fetchMock = vi.fn(async (url, init) => (String(url).includes("/protocols/photos") ? photos : respond(url, init)));
    vi.stubGlobal("fetch", fetchMock);
    render(<VisitSopButtons services={[{ id: "v1", serviceType: "Fixture Pest Service" }]} />);
    fireEvent.click(screen.getByRole("button", { name: "SOP" }));
    return fetchMock;
  }

  it("opens the visit's own SOP with one tap", async () => {
    const fetchMock = open(async () => answer(sop));
    expect(await screen.findByText("Treat the outside")).toBeInTheDocument();
    expect(calls(fetchMock).filter(([url]) => !url.includes("/photos"))).toEqual([["/admin/protocols/visit-sop/v1", "GET"]]);
  });

  it("lists the service's prices when the SOP has them", async () => {
    open(async () => answer({ ...sop, priceList: [{ title: "Trapping", rows: [{ label: "Each extra check", price: "$95" }] }] }));
    expect(within(await screen.findByRole("region", { name: "Trapping" })).getByRole("listitem")).toHaveTextContent("Each extra check$95");
  });

  it("shows each product and tool with its picture, and its label and SDS or that none is on file", async () => {
    forgetProductPhotos();
    const products = [{ id: "p1", product: "Fixture Bait", epa: "123-456", labelUrl: "https://example.test/label.pdf", sdsUrl: "https://example.test/sds.pdf" }, { id: "p2", product: "Fixture Dust" }];
    const gear = [{ key: "bg_sprayer", name: "B&G sprayer", photo: "data:image/webp;base64,gear", flow: "Pin stream 8.9 oz/min" }, { key: "flashlight", name: "Flashlight", photo: null }];
    open(async (url) => answer(String(url).endsWith("/inventory/photos") ? { photos: { p1: "data:image/webp;base64,bait" } } : { ...sop, products, gear }));
    const [bait, dust] = within(await screen.findByRole("list", { name: "Products" })).getAllByRole("listitem");
    await waitFor(() => expect(bait.querySelector("img")).toHaveAttribute("src", "data:image/webp;base64,bait"));
    expect(bait).toHaveTextContent("Fixture BaitEPA 123-456LabelSDS");
    fireEvent.click(within(bait).getByRole("button", { name: "Label" }));
    expect(screen.getByRole("dialog", { name: "Fixture Bait: label" })).toBeVisible();
    expect(dust.querySelector("img")).toBeNull();
    expect(dust).toHaveTextContent("Fixture DustNo label on fileNo SDS on file");
    const [sprayer, light] = within(screen.getByRole("list", { name: "Equipment" })).getAllByRole("listitem");
    expect(sprayer.querySelector("img")).toHaveAttribute("src", "data:image/webp;base64,gear");
    expect(sprayer).toHaveTextContent("B&G sprayerPin stream 8.9 oz/min");
    expect(light.querySelector("img")).toBeNull();
    expect(light).toHaveTextContent("Flashlight");
  });

  it.each([["an error", answer({}, false, 500)], ["no list", answer({})]])("keeps the SOP open when the pictures answer with %s", async (_name, photos) => {
    open(async () => answer(sop), photos);
    expect(await screen.findByText("Photos did not load.")).toBeInTheDocument();
    expect(screen.getByText("Treat the outside")).toBeInTheDocument();
  });

  it("over a visit's panel, what it opens is over it: its PDF and its photos", async () => {
    const card = { id: "ph1", name: "Fixture Roach", caption: "Adult", photoUrl: "data:image/webp;base64,x", looksLike: [], confusedWith: [] };
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("/protocols/photos")) return answer({ photos: [card] });
      if (!String(url).includes("pdf=1")) return answer(sop);
      return { ...answer({}), blob: async () => new Blob(), headers: new Headers({ "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="sop.pdf"' }) };
    }));
    render(<VisitSopSheet visit={{ id: "v1", serviceType: "Fixture Pest Service" }} layer={1100} onClose={() => {}} />);
    const layerOf = (name) => Number(screen.getByRole("dialog", { name }).closest('[style*="z-index"]').style.zIndex);
    fireEvent.click(await screen.findByRole("button", { name: /^Fixture Roach/ }));
    expect(layerOf("Fixture Roach")).toBeGreaterThanOrEqual(1100);
    fireEvent.click(screen.getByRole("button", { name: "Open", hidden: true }));
    await screen.findByRole("dialog", { name: "Fixture Pest Service" });
    expect(layerOf("Fixture Pest Service")).toBeGreaterThan(1100);
  });

  it("names each service when a stop has several", () => {
    render(<VisitSopButtons services={[{ id: "v1", serviceType: "Pest" }, { id: "v2", serviceType: "Lawn" }]} />);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["SOP: Pest", "SOP: Lawn"]);
  });

  it("says why there is no SOP, and offers no report", async () => {
    open(async () => answer({ available: false, unavailableReason: "No grass type is on file." }));
    expect(await screen.findByText("No grass type is on file.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "This step is wrong" })).not.toBeInTheDocument();
  });

  it("offers the steps of the card on the screen, not the written ones it took the place of", async () => {
    const treeShrub = { parts: ["Bring", "Spread: Snapshot 2.5TG", "Finish"], home: null, spread: [], finds: [], palmSizes: [], pictures: {} };
    open(async () => answer({ ...sop, treeShrub }));
    fireEvent.click(await screen.findByRole("button", { name: "This step is wrong" }));
    expect([...screen.getByLabelText("Step").options].map(({ text }) => text)).toEqual(["Choose a step", ...treeShrub.parts]);
    cleanup();
    const piece = { name: "Fixture piece", photo: null };
    const flea = { parts: ["Bring", "Check", "Finish"], visit: 2, products: [], gear: Object.fromEntries(["bg_sprayer", "flashlight", "gloves", "respirator", "safety_glasses"].map((key) => [key, piece])) };
    open(async () => answer({ ...sop, flea }));
    fireEvent.click(await screen.findByRole("button", { name: "This step is wrong" }));
    expect([...screen.getByLabelText("Step").options].map(({ text }) => text)).toEqual(["Choose a step", ...flea.parts]);
    cleanup();
    const boraCare = { parts: ["Bring", "Mix"], atticSqFt: null, dilutionLabel: "1:1 mix", hints: {}, pictures: {}, steps: {} };
    open(async () => answer({ ...sop, boraCare }));
    fireEvent.click(await screen.findByRole("button", { name: "This step is wrong" }));
    expect([...screen.getByLabelText("Step").options].map(({ text }) => text)).toEqual(["Choose a step", ...boraCare.parts]);
    cleanup();
    const mosquito = { parts: ["Bring", "Check", "Water", "Finish"], visit: 2, kind: "water", waits: [], products: [], pictures: {}, gear: { gloves: piece, safety_glasses: piece, particle_mask: piece } };
    open(async () => answer({ ...sop, mosquito }));
    fireEvent.click(await screen.findByRole("button", { name: "This step is wrong" }));
    expect([...screen.getByLabelText("Step").options].map(({ text }) => text)).toEqual(["Choose a step", ...mosquito.parts]);
    cleanup();
    const foam = { parts: ["Bring", "Drill", "Foam"], pictures: {}, steps: {} };
    open(async () => answer({ ...sop, foam }));
    fireEvent.click(await screen.findByRole("button", { name: "This step is wrong" }));
    expect([...screen.getByLabelText("Step").options].map(({ text }) => text)).toEqual(["Choose a step", ...foam.parts]);
    cleanup();
    const palm = { parts: ["Bring", "Check", "Finish"], visit: 3, finds: [], pictures: {}, steps: {} };
    open(async () => answer({ ...sop, palm }));
    fireEvent.click(await screen.findByRole("button", { name: "This step is wrong" }));
    expect([...screen.getByLabelText("Step").options].map(({ text }) => text)).toEqual(["Choose a step", ...palm.parts]);
  });

  it("keeps the labels and safety sheets of a general pest SOP on its card, and lists the card's parts to report", async () => {
    const pestCard = { parts: ["Bring", "Outside: band"], visitId: null, sizing: null, stations: null, finds: [], pictures: {}, steps: {}, mixRates: [] };
    const products = [{ id: "p1", product: "Fixture spray", epa: "123-45", labelUrl: "https://example.test/label.pdf", sdsUrl: "https://example.test/sds.pdf" }];
    open(async () => answer({ ...sop, pestCard, products }));
    expect(await screen.findByRole("heading", { name: "Labels" })).toBeInTheDocument();
    expect(screen.getByText("Fixture spray")).toBeInTheDocument();
    expect(screen.getByText("SDS")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Check" }));
    expect(screen.queryByRole("heading", { name: "Labels" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "This step is wrong" }));
    expect([...screen.getByLabelText("Step").options].map(({ text }) => text)).toEqual(["Choose a step", ...pestCard.parts]);
  });

  it("keeps the labels and safety sheets of an SOP that a step card took the place of", async () => {
    const products = [{ id: "p1", product: "Fixture spray", epa: "123-45", labelUrl: "https://example.test/label.pdf", sdsUrl: "https://example.test/sds.pdf" }];
    const palm = { parts: ["Bring"], visit: 3, finds: [], pictures: {}, steps: {} };
    const lawn = { parts: ["Bring"], ways: [], whole: [], weeds: null, spots: [], seen: {}, nextDay: null, pictures: {}, gear: {} };
    for (const card of [{ palm }, { lawn }]) {
      open(async () => answer({ ...sop, ...card, products }));
      expect(await screen.findByRole("heading", { name: "Labels" })).toBeInTheDocument();
      expect(screen.getByText("Fixture spray")).toBeInTheDocument();
      expect(screen.getByText("SDS")).toBeInTheDocument();
      cleanup();
    }
  });

  it("keeps the safety rules and notes under a lawn card, whose rates need them", async () => {
    const lawn = { parts: ["Bring"], ways: [], whole: [], weeds: null, spots: [], seen: {}, nextDay: null, pictures: {}, gear: {} };
    open(async () => answer({ ...sop, lawn, safetyRules: ["Fixture half nitrogen rule"], notes: ["Fixture lawn note"] }));
    expect(await screen.findByText("Fixture half nitrogen rule")).toBeInTheDocument();
    expect(screen.getByText("Fixture lawn note")).toBeInTheDocument();
  });

  it("puts what every visit starts with above a step card, which has only its own safety", async () => {
    const palm = { parts: ["Bring"], visit: 3, finds: [], pictures: {}, steps: {} };
    open(async () => answer({ ...sop, palm, everyVisit: ["Fixture cone line"], safetyRules: ["Fixture cone line", "Fixture program rule"] }));
    expect(await screen.findByText("Fixture cone line")).toBeInTheDocument();
    expect(screen.queryByText("Fixture program rule")).not.toBeInTheDocument();
  });

  it("reports one step with its revision, and keeps the words when the send fails", async () => {
    let fail = true;
    const fetchMock = open(async (url, init) => (init?.method !== "POST" ? answer(sop) : fail ? answer({ error: "Fixture refusal" }, false, 409) : answer({ id: "r1" }, true, 201)));
    fireEvent.click(await screen.findByRole("button", { name: "This step is wrong" }));
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Step"), { target: { value: "Treat the outside" } });
    fireEvent.change(screen.getByLabelText("What is wrong"), { target: { value: "Inside comes first" } });
    fireEvent.click(send);
    expect(await screen.findByText("Fixture refusal")).toBeInTheDocument();
    expect(screen.getByLabelText("What is wrong")).toHaveValue("Inside comes first");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Sent to the office.")).toBeInTheDocument();
    expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body)).toEqual({ revision: "1a2b3c4d5e", step: "Treat the outside", note: "Inside comes first" });
  });
});

describe("open step reports", () => {
  const report = { id: "r1", revision: "1a2b3c4d5e", step: "Treat the outside", note: "Inside comes first", created_at: "2026-12-21T15:00:00Z", service_name: "Fixture Pest Service", technician_name: "Fixture tech", visit_date: "2026-12-20" };

  it("shows nothing when nothing is open", async () => {
    const fetchMock = vi.fn(async () => answer({ reports: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<SopStepReports />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("closes a report and drops it from the list", async () => {
    let open = [report];
    const fetchMock = vi.fn(async (_url, init) => { if (init?.method === "POST") open = []; return answer({ reports: open }); });
    vi.stubGlobal("fetch", fetchMock);
    render(<SopStepReports />);
    fireEvent.click(await screen.findByRole("button", { name: "Mark as fixed" }));
    await waitFor(() => expect(screen.queryByText("Inside comes first")).not.toBeInTheDocument());
    expect(calls(fetchMock)).toContainEqual(["/admin/protocols/step-reports/r1/close", "POST"]);
  });

  it("loads the reports again from Retry", async () => {
    let up = false;
    vi.stubGlobal("fetch", vi.fn(async () => (up ? answer({ reports: [report] }) : { ok: false, status: 500, json: async () => ({}) })));
    render(<SopStepReports />);
    expect(await screen.findByText("Could not load the SOP step reports.")).toBeVisible();
    up = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Inside comes first")).toBeVisible();
  });
});
