// @vitest-environment jsdom
// On a phone a sideways finger opens the next section (owner 2026-12-26). It must not drop work, and must work again once
// the work is saved. Synthetic data only; every request is answered here.
import React, { useState } from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import AdminPriceChangePage from "./AdminPriceChangePage";
import BlogPage from "./BlogPage";
import SettingsPage from "./SettingsPage";
import SocialMediaPage from "./SocialMediaPage";
import SharedBillsPanel from "./tax/SharedBillsPanel";

vi.mock("./social/SocialVideos", () => ({ default: () => null }));
vi.mock("@react-google-maps/api", () => ({ useJsApiLoader: () => ({ isLoaded: true }), GoogleMap: () => <div>Map</div>, Marker: () => null, InfoWindow: () => null }));

let answers;
beforeEach(() => {
  answers = {};
  vi.stubGlobal("innerWidth", 390);
  Element.prototype.scrollTo = vi.fn();
  localStorage.setItem("waves_admin_token", "synthetic-token");
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const path = String(url).replace(/^.*\/api\/admin/, "").split("?")[0];
    const [status, body] = answers[`${options.method || "GET"} ${path}`] || [200, {}];
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); delete Element.prototype.scrollTo; });

const open = (name) => within(screen.getAllByRole("navigation")[0]).getByRole("button", { current: "page", name });
// Long enough for the page to listen, or for a slide to end.
const settle = () => new Promise((done) => { setTimeout(done, 250); });
async function swipe(from) {
  document.activeElement?.blur();
  await settle();
  const page = screen.getAllByRole("navigation")[0];
  const at = (x) => ({ touches: [{ clientX: x, clientY: 500 }], cancelable: true });
  const area = page.parentElement.parentElement;
  fireEvent.touchStart(from || area, at(300));
  fireEvent.touchMove(from || area, at(120));
  fireEvent.touchEnd(from || area, { touches: [] });
  await settle();
}
const type = (field, value) => { fireEvent.focusIn(field); fireEvent.change(field, { target: { value } }); };

function Page({ children }) {
  const [tab, setTab] = useState("Work");
  return (
    <div>
      <AdminCommandHeader swipe title="Page" sections={["Work", "Next"].map((key) => ({ key, label: key }))} activeKey={tab} onSectionChange={setTab} />
      {tab === "Work" && children}
    </div>
  );
}

it("a finger on the SEO map moves the map, not the page", async () => {
  vi.stubEnv("VITE_GOOGLE_MAPS_API_KEY", "synthetic"); // read as the file loads
  const { default: GeoGridMap } = await import("../../components/admin/GeoGridMap");
  render(<Page><GeoGridMap /></Page>);
  await swipe(await screen.findByText("Map"));
  expect(open("Work")).toBeInTheDocument();
  await swipe();
  expect(open("Next")).toBeInTheDocument();
  vi.unstubAllEnvs();
});

it("Blog goes through its post lists, then on to Autopilot", async () => {
  render(<MemoryRouter initialEntries={["/admin/blog"]}><BlogPage /></MemoryRouter>);
  await swipe();
  expect(open("Posts")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Drafts" })).toHaveAttribute("aria-current", "page");
  await swipe();
  expect(open("Autopilot")).toBeInTheDocument();
});

it("Social keeps a written post until it is published, and again when publishing fails", async () => {
  answers["POST /social-media/preview"] = [200, { facebook: "Written for you", instagram: "", linkedin: "", gbp: "" }];
  answers["POST /social-media/publish"] = [500, { error: "Down" }];
  render(<MemoryRouter initialEntries={["/admin/social-media?tab=compose"]}><SocialMediaPage /></MemoryRouter>);
  fireEvent.change(await screen.findByPlaceholderText("Blog post title or topic..."), { target: { value: "Example" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  await screen.findByDisplayValue("Written for you");
  const publish = () => fireEvent.click(screen.getAllByRole("button", { name: "Publish" }).at(-1));
  await swipe();
  expect(screen.getByDisplayValue("Written for you")).toBeInTheDocument();
  publish();
  await screen.findByText(/^Publish failed/);
  await swipe();
  expect(screen.getByDisplayValue("Written for you")).toBeInTheDocument();
  // One site took it and one did not: the words for the second are still only here.
  answers["POST /social-media/publish"] = [200, { platforms: [{ platform: "facebook", success: true }, { platform: "instagram", error: "Down" }] }];
  publish();
  await screen.findByText(/1 failed$/);
  await swipe();
  expect(screen.getByDisplayValue("Written for you")).toBeInTheDocument();
  answers["POST /social-media/publish"] = [200, { platforms: [{ platform: "facebook", success: true }] }];
  publish();
  await screen.findByText(/^Published: 1.* 0 failed$/);
  await swipe();
  expect(screen.queryByDisplayValue("Written for you")).toBeNull();
});

it("a campaign holds Social while its drafts are written, and until they are saved", async () => {
  answers["POST /social-media/campaign-builder/preview"] = [200, { drafts: { facebook: "Draft words" }, validation: {} }];
  answers["POST /social-media/campaign-builder/save"] = [200, {}];
  let finish;
  const answer = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options = {}) => {
    if (String(url).endsWith("/campaign-builder/preview")) await new Promise((done) => { finish = done; });
    return answer(url, options);
  });
  render(<MemoryRouter initialEntries={["/admin/social-media?tab=campaigns"]}><SocialMediaPage /></MemoryRouter>);
  const topic = await screen.findByPlaceholderText("termite swarm season");
  fireEvent.click(screen.getByRole("button", { name: "Generate Drafts" }));
  await swipe();
  expect(topic).toBeInTheDocument();
  finish();
  await screen.findByDisplayValue("Draft words");
  await swipe();
  expect(topic).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^Save/ }));
  await screen.findByText("Campaign saved as social draft");
  await swipe();
  expect(topic).not.toBeInTheDocument();
});

it("Social lets go of a title typed and then deleted", async () => {
  render(<MemoryRouter initialEntries={["/admin/social-media?tab=compose"]}><SocialMediaPage /></MemoryRouter>);
  const title = await screen.findByPlaceholderText("Blog post title or topic...");
  fireEvent.change(title, { target: { value: "Example" } });
  await swipe();
  expect(title).toBeInTheDocument();
  fireEvent.change(title, { target: { value: "" } });
  await swipe();
  expect(title).not.toBeInTheDocument();
});

it("a price notice holds the page until it is sent", async () => {
  answers["POST /price-change/preview"] = [200, { count: 1, invalidCount: 0, overCap: false, digest: "d", rows: [{ customerId: "k1", name: "Avery Example", current: "$39.00", next: "$42.00", hasEmail: true, hasPhone: true }] }];
  answers["POST /price-change/send"] = [200, { ok: true, message: "1 notice created." }];
  render(<Page><AdminPriceChangePage /></Page>);
  type(screen.getByLabelText("Change ($ / month)"), "3");
  await swipe();
  expect(open("Work")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Preview customers" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Send 1 price notice/ }));
  fireEvent.click(screen.getByRole("button", { name: "Send notices" }));
  await screen.findByText("1 notice created.");
  await swipe();
  expect(open("Next")).toBeInTheDocument();
});

it("home office figures hold the page until they are saved", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => new Response(JSON.stringify(
    options.method === "PUT" ? { row: { method: "simplified", sq_ft: 150, months: 12 }, deduction: 750 } : { bills: [], categories: [], row: null },
  ), { status: 200 })));
  render(<Page><SharedBillsPanel /></Page>);
  await waitFor(() => expect(screen.getByRole("button", { name: "Save home office" })).toBeEnabled());
  type(screen.getByLabelText("Office square feet"), "150.0");
  await swipe();
  expect(open("Work")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Save home office" }));
  await screen.findByText(/^Saved\./);
  await swipe();
  expect(open("Next")).toBeInTheDocument();
});

it("a half-filled cost card holds Settings, beside operating costs that ask for themselves", async () => {
  answers["GET /auth/me"] = [200, { id: "a1", name: "Synthetic operator", role: "admin" }];
  answers["GET /revenue/settings"] = [200, { settings: {} }];
  answers["GET /cost-cards"] = [200, { enabled: true, today: "2026-12-26", technicians: [], vehicles: [{ id: "v1", name: "Sample Truck", status: "active", cards: [] }] }];
  answers["GET /cost-cards/rates"] = [200, { date: "2026-12-26", technicians: [], vehicles: [] }];
  render(<MemoryRouter initialEntries={["/admin/settings?tab=operating-costs"]}><SettingsPage /></MemoryRouter>);
  const loss = await screen.findByLabelText("Loss of value per year");
  type(loss, "6000");
  await swipe();
  expect(loss).toBeInTheDocument();
  // Saving starts the boxes over, so nothing can be typed that the save does not hold.
  let finish;
  const answer = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options = {}) => {
    if (options.method === "POST") await new Promise((done) => { finish = done; });
    return answer(url, options);
  });
  fireEvent.click(screen.getByRole("button", { name: /Add/ }));
  await waitFor(() => expect(loss).toBeDisabled());
  finish();
  await screen.findByText("Card added.");
  await swipe();
  expect(screen.queryByLabelText("Loss of value per year")).toBeNull();
});
