// @vitest-environment jsdom
// Operations audit OP-02/03/04/06/07 (Field assessment): late responses never
// land under another customer, failed reads are failures, unscored metrics are
// not 0%, and a DATE shows its own calendar day.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import LawnAssessmentPanel from "./LawnAssessmentPanel";

const alice = { id: "customer-a", firstName: "Alice", lastName: "Example", address: "1 Synthetic St", phone: "941-555-0101" };
const blair = { id: "customer-b", firstName: "Blair", lastName: "Example", address: "2 Synthetic St", phone: "941-555-0102" };
const ok = (data) => ({ ok: true, json: async () => data });
const fail = (status, body) => ({ ok: false, status, json: async () => body, clone() { return this; } });
const historyRow = (observations, extra = {}) => ({
  id: `${observations}-row`, service_date: "2026-10-30T00:00:00.000Z", season: "shoulder", confirmed_by_tech: true,
  turf_density: 80, weed_suppression: 70, color_health: 60, fungus_control: 50, thatch_level: 40, observations, ...extra,
});

// Reads the test holds open resolve in any order; the rest answer at once.
let pending;
let answers;
function installFetch() {
  pending = {};
  vi.stubGlobal("fetch", vi.fn((url) => {
    const path = String(url).replace(/^\/api/, "");
    if (answers[path]) return Promise.resolve(answers[path]());
    return new Promise((resolve) => { pending[path] = resolve; });
  }));
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("lawn_guide_seen", "1");
  localStorage.setItem("waves_admin_token", "fixture-token");
  vi.stubGlobal("alert", vi.fn());
  answers = { "/admin/lawn-assessment/customers": () => ok({ customers: [alice, blair] }) };
  installFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const clickFor = async (customer, button) => {
  const name = await screen.findByText(`${customer.firstName} ${customer.lastName}`);
  const card = name.closest(".grid > *") || name.parentElement.parentElement;
  fireEvent.click(Array.from(card.querySelectorAll("button")).find((b) => b.textContent.trim() === button));
};

it("a late history read for Alice never shows under Blair's heading", async () => {
  render(<LawnAssessmentPanel />);
  await clickFor(alice, "History");
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  await clickFor(blair, "History");
  await act(async () => pending["/admin/lawn-assessment/history/customer-b"](ok({ history: [historyRow("Blair-only observation")] })));
  await act(async () => pending["/admin/lawn-assessment/history/customer-a"](ok({ history: [historyRow("Alice-only observation")] })));
  expect(screen.getByRole("heading", { name: /Blair Example\s+—\s+Assessment History/ })).toBeInTheDocument();
  expect(screen.getByText("Blair-only observation")).toBeInTheDocument();
  expect(screen.queryByText("Alice-only observation")).not.toBeInTheDocument();
});

it("a late turf profile read for Alice never fills Blair's form", async () => {
  render(<LawnAssessmentPanel />);
  await clickFor(alice, "Profile");
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  await clickFor(blair, "Profile");
  await act(async () => pending["/admin/customers/customer-b/turf-profile"](ok({ profile: { municipality: "Blair town" } })));
  await act(async () => pending["/admin/customers/customer-a/turf-profile"](ok({ profile: { municipality: "Alice town" } })));
  expect(screen.getByRole("heading", { name: /Blair Example\s+—\s+Turf/ })).toBeInTheDocument();
  expect(screen.getByDisplayValue("Blair town")).toBeInTheDocument();
  expect(screen.queryByDisplayValue("Alice town")).not.toBeInTheDocument();
});

it("all photos rejected: stays on capture with the server's retake message", async () => {
  class FixtureFileReader { readAsDataURL() { this.onload({ target: { result: "data:image/jpeg;base64,cGhvdG8=" } }); } }
  class FixtureImage { set src(_value) { this.width = 800; this.height = 600; this.onload(); } }
  vi.stubGlobal("FileReader", FixtureFileReader);
  vi.stubGlobal("Image", FixtureImage);
  answers["/admin/lawn-assessment/assess"] = () => ok({
    success: false,
    message: "All photos failed quality check. Please retake with better lighting, closer to the lawn, avoiding shadows.",
    qualityResults: [{ photoIndex: 0, passed: false, issues: ["blurry"] }],
    photoCount: 1,
  });
  const { container } = render(<LawnAssessmentPanel />);
  await clickFor(alice, "Assess");
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(["x"], "lawn.jpg", { type: "image/jpeg" })] } });
  fireEvent.click(await screen.findByRole("button", { name: /Analyze 1 Photo/ }));
  await screen.findByText(/All photos failed quality check. Please retake/);
  expect(screen.getByRole("button", { name: /Analyze 1 Photo/ })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Confirm Scores" })).not.toBeInTheDocument();
});

it("a failed customer read is a failure with Try again, not an empty schedule", async () => {
  let fail = true;
  answers["/admin/lawn-assessment/customers"] = () => (fail ? { ok: false, status: 503, json: async () => ({}) } : ok({ customers: [alice] }));
  render(<LawnAssessmentPanel />);
  expect(await screen.findByText("Couldn't load today's lawn customers.")).toBeInTheDocument();
  expect(screen.queryByText(/No lawn visits left today/)).not.toBeInTheDocument();
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Alice Example")).toBeInTheDocument();
  expect(screen.queryByText("Couldn't load today's lawn customers.")).not.toBeInTheDocument();
});

it("history shows the stored calendar day, unscored metrics as not scored, and measured zero as 0%", async () => {
  answers["/admin/lawn-assessment/history/customer-a"] = () => ok({ history: [historyRow("Synthetic pending read", {
    confirmed_by_tech: false, turf_density: 0, weed_suppression: null, color_health: null, fungus_control: null,
  })] });
  render(<LawnAssessmentPanel />);
  await clickFor(alice, "History");
  expect(await screen.findByText("10/30/2026")).toBeInTheDocument();
  expect(screen.getAllByText("Not scored")).toHaveLength(3);
  expect(screen.getByText("0%")).toBeInTheDocument();
  expect(screen.getByText("40%")).toBeInTheDocument();
  expect(screen.getByText("Not confirmed")).toBeInTheDocument();
});

it("a late profile save for Alice never refills Blair's form", async () => {
  answers["/admin/customers/customer-a/turf-profile"] = () => ok({ profile: { municipality: "Alice town" } });
  answers["/admin/customers/customer-b/turf-profile"] = () => ok({ profile: { municipality: "Blair town" } });
  render(<LawnAssessmentPanel />);
  await clickFor(alice, "Profile");
  expect(await screen.findByDisplayValue("Alice town")).toBeInTheDocument();
  // Hold Alice's save open: the PUT goes to the same path as the read.
  delete answers["/admin/customers/customer-a/turf-profile"];
  fireEvent.click(screen.getByRole("button", { name: /Save/ }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  await clickFor(blair, "Profile");
  expect(await screen.findByDisplayValue("Blair town")).toBeInTheDocument();
  await act(async () => pending["/admin/customers/customer-a/turf-profile"](ok({ profile: { municipality: "Alice saved" } })));
  expect(screen.getByDisplayValue("Blair town")).toBeInTheDocument();
  expect(screen.queryByDisplayValue("Alice saved")).not.toBeInTheDocument();
  expect(screen.getByText("Turf profile saved for Alice Example.")).toBeInTheDocument();
});

// Admin audit 2026-12-19: results show on the page (no OK pop-up), with the
// server's own reason; photo picks keep their order; lists and Back say what
// is true.
function stubPhotoReads() {
  vi.stubGlobal("FileReader", class {
    readAsDataURL(file) { this.onload({ target: { result: `data:image/jpeg;base64,${btoa(file.name)}` } }); }
  });
  vi.stubGlobal("Image", class { set src(_value) { this.width = 800; this.height = 600; this.onload(); } });
}
const photoFiles = (...names) => names.map((n) => new File([n], `${n}.jpg`, { type: "image/jpeg" }));
const search = () => screen.getByLabelText("Search today's lawn customers");

it("a refused analysis shows the server's own reason on the page", async () => {
  stubPhotoReads();
  answers["/admin/lawn-assessment/assess"] = () => fail(400, { error: "Photo 1 is too large. Retake it or remove it." });
  const { container } = render(<LawnAssessmentPanel />);
  await clickFor(alice, "Assess");
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: photoFiles("front") } });
  fireEvent.click(await screen.findByRole("button", { name: /Analyze 1 Photo/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Analysis failed: Photo 1 is too large. Retake it or remove it.");
  expect(screen.queryByText(/HTTP 400/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "OK" })).not.toBeInTheDocument();
});

it("picking five photos keeps the first three in pick order and counts the rest", async () => {
  stubPhotoReads();
  const { container } = render(<LawnAssessmentPanel />);
  await clickFor(alice, "Assess");
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: photoFiles("a", "b", "c", "d", "e") } });
  expect(await screen.findByText("3 photos per visit. 2 not added.")).toBeInTheDocument();
  const shown = Array.from(container.querySelectorAll("img")).map((img) => atob(img.getAttribute("src").split(",")[1]));
  expect(shown).toEqual(["a.jpg", "b.jpg", "c.jpg"]);
  expect(screen.getByRole("button", { name: /Analyze 3 Photos/ })).toBeInTheDocument();
});

it("an empty day says no lawn visits are left, and a search with no match says no match", async () => {
  answers["/admin/lawn-assessment/customers"] = () => ok({ customers: [] });
  render(<LawnAssessmentPanel />);
  expect(await screen.findByText("No lawn visits left today.")).toBeInTheDocument();
  cleanup();
  answers["/admin/lawn-assessment/customers"] = () => ok({ customers: [alice] });
  render(<LawnAssessmentPanel />);
  await screen.findByText("Alice Example");
  fireEvent.change(search(), { target: { value: "zzz" } });
  expect(screen.getByText("No match.")).toBeInTheDocument();
  expect(screen.queryByText("No lawn visits left today.")).not.toBeInTheDocument();
});

it("server search rows show only while their search is typed", async () => {
  // The server matched a second contact's name; the row itself does not carry it.
  answers["/admin/lawn-assessment/customers?q=dana"] = () => ok({ customers: [{ id: "customer-e", firstName: "Evan", lastName: "Example", address: "5 Synthetic St" }] });
  render(<LawnAssessmentPanel />);
  await screen.findByText("Alice Example");
  fireEvent.change(search(), { target: { value: "dana" } });
  expect(await screen.findByText("Evan Example")).toBeInTheDocument();
  fireEvent.change(search(), { target: { value: "" } });
  expect(screen.queryByText("Evan Example")).not.toBeInTheDocument();
  expect(screen.getByText("Alice Example")).toBeInTheDocument();
  expect(screen.getByText("Blair Example")).toBeInTheDocument();
});

it("history lists the latest visit first and shows Condition on score scale 2", async () => {
  answers["/admin/lawn-assessment/history/customer-a"] = () => ok({ history: [
    historyRow("Older visit", { service_date: "2026-09-01T00:00:00.000Z", score_scale: 1, stress_damage: 33 }),
    historyRow("Newer visit", { service_date: "2026-11-01T00:00:00.000Z", score_scale: 2, stress_damage: 65 }),
  ] });
  render(<LawnAssessmentPanel />);
  await clickFor(alice, "History");
  await screen.findByText("Newer visit");
  expect(screen.getAllByText(/^(Newer|Older) visit$/).map((n) => n.textContent)).toEqual(["Newer visit", "Older visit"]);
  expect(screen.getAllByText("Condition")).toHaveLength(1);
  expect(screen.getByText("65%")).toBeInTheDocument();
  expect(screen.queryByText("33%")).not.toBeInTheDocument();
});

it("Back warns before dropping an unconfirmed review, and Stay keeps it", async () => {
  stubPhotoReads();
  answers["/admin/lawn-assessment/assess"] = () => ok({
    assessment: { id: "fixture-assessment" }, season: "peak",
    adjustedScores: { turf_density: 80, weed_suppression: 80, color_health: 80, fungus_control: 80, thatch_level: 80 },
  });
  const { container } = render(<LawnAssessmentPanel />);
  await clickFor(alice, "Assess");
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: photoFiles("front") } });
  fireEvent.click(await screen.findByRole("button", { name: /Analyze 1 Photo/ }));
  await screen.findByRole("button", { name: "Confirm Scores" });
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(await screen.findByText("Leave without confirming the scores?")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Stay" }));
  await waitFor(() => expect(screen.queryByText("Leave without confirming the scores?")).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: "Confirm Scores" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
  expect(await screen.findByText("Blair Example")).toBeInTheDocument();
});

it("Back leaves an unchanged turf profile at once and warns about an edited one", async () => {
  answers["/admin/customers/customer-a/turf-profile"] = () => ok({ profile: { municipality: "Alice town" } });
  render(<LawnAssessmentPanel />);
  await clickFor(alice, "Profile");
  await screen.findByDisplayValue("Alice town");
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(await screen.findByText("Blair Example")).toBeInTheDocument();
  expect(screen.queryByText("Leave without saving the turf profile?")).not.toBeInTheDocument();
  await clickFor(alice, "Profile");
  fireEvent.change(await screen.findByDisplayValue("Alice town"), { target: { value: "Alice city" } });
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
  expect(await screen.findByText("Blair Example")).toBeInTheDocument();
});

it("a refused profile save names the customer and the server's reasons", async () => {
  answers["/admin/customers/customer-a/turf-profile"] = () => ok({ profile: { municipality: "Alice town" } });
  render(<LawnAssessmentPanel />);
  await clickFor(alice, "Profile");
  await screen.findByDisplayValue("Alice town");
  answers["/admin/customers/customer-a/turf-profile"] = () => fail(400, { error: "Invalid payload", details: ["soil_ph must be between 0 and 14"] });
  fireEvent.click(screen.getByRole("button", { name: /Save/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Turf profile not saved for Alice Example: soil_ph must be between 0 and 14");
  // The edits were never stored, so leaving still warns.
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(await screen.findByText("Leave without saving the turf profile?")).toBeInTheDocument();
});

const scoredRead = (scores = {}, extra = {}) => ok({
  assessment: { id: "fixture-assessment" }, season: "peak",
  adjustedScores: { turf_density: 80, weed_suppression: 80, color_health: 80, fungus_control: 80, thatch_level: 80, ...scores },
  ...extra,
});
async function reachReview(container, customer = alice) {
  await clickFor(customer, "Assess");
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: photoFiles("front") } });
  fireEvent.click(await screen.findByRole("button", { name: /Analyze 1 Photo/ }));
  await screen.findByRole("button", { name: "Confirm Scores" });
}

it("a confirmation that lands after the operator left changes nothing on screen", async () => {
  stubPhotoReads();
  answers["/admin/lawn-assessment/assess"] = () => scoredRead();
  const { container } = render(<LawnAssessmentPanel />);
  await reachReview(container);
  fireEvent.click(screen.getByRole("button", { name: "Confirm Scores" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
  await screen.findByText("Blair Example");
  await reachReview(container, blair);
  await act(async () => pending["/admin/lawn-assessment/confirm"](ok({ success: true, confirmed: true, assessment: { id: "fixture-assessment", confirmed_by_tech: true } })));
  expect(screen.queryByText("Assessment confirmed.")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Confirm Scores" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Done" })).not.toBeInTheDocument();
});

it("a confirmed review locks the fill-in score and the irrigation check", async () => {
  stubPhotoReads();
  answers["/admin/lawn-assessment/assess"] = () => scoredRead({ color_health: null });
  answers["/admin/lawn-assessment/confirm"] = () => ok({ success: true, confirmed: true, assessment: { id: "fixture-assessment", confirmed_by_tech: true } });
  const { container } = render(<LawnAssessmentPanel />);
  await reachReview(container);
  fireEvent.change(screen.getByLabelText("Enter Color Health"), { target: { value: "70" } });
  fireEvent.click(screen.getByRole("button", { name: "Confirm Scores" }));
  expect(await screen.findByText("Assessment confirmed.")).toBeInTheDocument();
  expect(screen.getByLabelText("Enter Color Health")).toBeDisabled();
  expect(screen.getByLabelText("Inches per week")).toBeDisabled();
  expect(screen.getByLabelText("Irrigation notes")).toBeDisabled();
  // Done takes the whole row; Retake no longer applies.
  expect(screen.getByRole("button", { name: "Done" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Retake" })).not.toBeInTheDocument();
});

it("each scored metric shows its read once, in its score band's theme color", async () => {
  stubPhotoReads();
  answers["/admin/lawn-assessment/assess"] = () => scoredRead({ weed_suppression: 60, thatch_level: 40, color_health: null });
  const { container } = render(<LawnAssessmentPanel />);
  await reachReview(container);
  expect(screen.getAllByText("80%")).toHaveLength(2);
  for (const tile of screen.getAllByText("80%")) expect(tile).toHaveClass("text-waves-success");
  expect(screen.getByText("60%")).toHaveClass("text-warn-fg");
  expect(screen.getByText("40%")).toHaveClass("text-alert-fg");
  expect(screen.getAllByText("AI left this blank")).toHaveLength(1);
  expect(screen.getByLabelText("Enter Color Health")).toHaveValue(null);
});

it("a model disagreement tints its own tile, not a card surface that dark mode paints over", async () => {
  stubPhotoReads();
  answers["/admin/lawn-assessment/assess"] = () =>
    scoredRead({}, { divergenceFlags: [{ metric: "color_health", claude: 82, gemini: 58 }] });
  const { container } = render(<LawnAssessmentPanel />);
  await reachReview(container);
  expect(screen.getByText(/AI models disagreed on 1 metric by more than 20 points/)).toBeInTheDocument();
  const tile = screen.getByText("Claude 82% · Gemini 58%").parentElement;
  expect(tile).toHaveTextContent("Color Health");
  expect(tile).toHaveClass("waves-tint-warn");
  // admin-dark.css gives every .bg-white surface the dark card color, over the tint.
  expect(tile).not.toHaveClass("bg-white");
  expect(screen.getByText("Turf Density").parentElement).not.toHaveClass("waves-tint-warn");
});

it("turf profile choices read as words while the saved values stay the same", async () => {
  answers["/admin/customers/customer-a/turf-profile"] = () => ok({ profile: { grass_type: "st_augustine", irrigation_type: "in_ground" } });
  render(<LawnAssessmentPanel />);
  await clickFor(alice, "Profile");
  expect(await screen.findByRole("option", { name: "St. Augustine" })).toHaveValue("st_augustine");
  expect(screen.getByRole("option", { name: "Partial shade" })).toHaveValue("partial_shade");
  expect(screen.getByRole("option", { name: "In-ground" })).toHaveValue("in_ground");
  expect(screen.getByLabelText("Grass type")).toHaveValue("st_augustine");
});

it("a customer with no visit today warns that Confirm texts the customer", async () => {
  stubPhotoReads();
  answers["/admin/lawn-assessment/assess"] = () => scoredRead();
  answers["/admin/lawn-assessment/customers"] = () => ok({ customers: [alice, { ...blair, serviceId: "visit-b" }] });
  const { container } = render(<LawnAssessmentPanel />);
  await reachReview(container);
  expect(screen.getByText("No visit today: Confirm also texts the customer their lawn report.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
  await reachReview(container, blair);
  expect(screen.queryByText(/Confirm also texts the customer/)).not.toBeInTheDocument();
});

it("History opens at once with Loading, and a failed read returns to the list with the reason", async () => {
  render(<LawnAssessmentPanel />);
  await clickFor(alice, "History");
  expect(screen.getByText("Loading…")).toBeInTheDocument();
  await act(async () => pending["/admin/lawn-assessment/history/customer-a"](fail(404, { error: "Customer not found" })));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load history: Customer not found");
  expect(screen.getByText("Blair Example")).toBeInTheDocument();
});

it("a stored soil test date fills the date field", async () => {
  answers["/admin/customers/customer-a/turf-profile"] = () => ok({ profile: { soil_test_date: "2026-04-10T00:00:00.000Z" } });
  render(<LawnAssessmentPanel />);
  await clickFor(alice, "Profile");
  expect(await screen.findByLabelText("Last soil test date")).toHaveValue("2026-04-10");
});

it("Back warns before dropping picked photos or a running analysis", async () => {
  stubPhotoReads();
  const { container } = render(<LawnAssessmentPanel />);
  await clickFor(alice, "Assess");
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(await screen.findByText("Blair Example")).toBeInTheDocument();
  await clickFor(alice, "Assess");
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: photoFiles("front") } });
  await screen.findByRole("button", { name: /Analyze 1 Photo/ });
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(await screen.findByText("Leave without analyzing these photos?")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Stay" }));
  fireEvent.click(await screen.findByRole("button", { name: /Analyze 1 Photo/ }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(await screen.findByText("Leave before the analysis finishes?")).toBeInTheDocument();
});
