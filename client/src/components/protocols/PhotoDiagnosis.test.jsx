// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../lib/adminFetch";
import { fileToImagePart } from "../../utils/ibImages";
import PhotoDiagnosis from "./PhotoDiagnosis";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../../utils/ibImages", () => ({ fileToImagePart: vi.fn() }));

const NEEDLES = { name: "Spanish needles", problem: "weed_spots", confidence: "high", check: "Look for barbed seeds.", inspect: false };
const CHINCH = { name: "Chinch bugs", problem: "chinch_bugs", confidence: "medium", check: "Part the thatch at the edge.", inspect: false };
const found = (findings, more) => ({ shows: "problem", grass: "unknown", findings, text: null, ...more });
const reply = (body, ok = true) => ({ ok, json: async () => body });

let result;
let answers;
beforeEach(() => {
  result = found([NEEDLES, CHINCH]);
  answers = {
    "/tech/snap-id/diagnose": async () => reply({ ok: true, result }),
    "/tech/snap-id/lawn-products?grass=st_augustine": async () => reply({ month: "Dec", products: [] }),
  };
  fileToImagePart.mockReset().mockImplementation(async (file) => ({ data: `${file.name}-data`, mediaType: "image/jpeg", previewUrl: "data:image/jpeg;base64,x" }));
  adminFetch.mockReset().mockImplementation((path) => answers[path]());
});
afterEach(cleanup);

const button = (name) => screen.getByRole("button", { name });
const sent = (path) => adminFetch.mock.calls.filter(([url]) => url === path).map(([, options]) => options.body);
const rows = (name) => within(screen.getByRole("region", { name })).getAllByRole("listitem").map((row) => row.textContent);
async function diagnose(props, ...names) {
  render(<PhotoDiagnosis onClose={vi.fn()} {...props} />);
  fireEvent.change(screen.getByLabelText("Photos to diagnose"), { target: { files: (names.length ? names : ["a"]).map((name) => new File(["x"], name, { type: "image/jpeg" })) } });
  await act(async () => {});
  await act(async () => { fireEvent.click(button("Diagnose")); });
}

it("reads all the photos once, for the line it was opened from, and says what, how sure and what to check", async () => {
  await diagnose({ line: "tree_shrub" }, "a", "b");
  expect(sent("/tech/snap-id/diagnose")).toEqual([{ line: "tree_shrub", grassType: "", images: [{ data: "a-data", mediaType: "image/jpeg" }, { data: "b-data", mediaType: "image/jpeg" }] }]);
  expect(rows("Likely")).toEqual(["Spanish needlesHigh", "Chinch bugsMedium"]);
  expect(rows("Check next")).toEqual(["Look for barbed seeds.", "Part the thatch at the edge."]);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("asks a visit for its own products by the lawn's problem, or by name when it has none, and makes no report there", async () => {
  result = found([NEEDLES, { ...CHINCH, name: "Sooty mold", problem: null }]);
  const use = vi.fn(() => <p>Products</p>);
  await diagnose({ line: "lawn", use });
  expect(use).toHaveBeenLastCalledWith(["Weed spots", "Sooty mold"]);
  expect(screen.getByText("Products")).toBeVisible();
});

it.each([
  ["another grass than this lawn's", { line: "lawn" }, "bahia", "Check the grass. It looks like Bahia."],
  ["the same grass", { line: "lawn" }, "st_augustine", null],
  ["a visit with that grass", { line: "lawn", grass: "bahia" }, "bahia", null],
  ["a grass that cannot be told", { line: "lawn" }, "unknown", null],
  ["a lawn behind a pest", { line: "pest" }, "bahia", null],
])("warns about the grass only when it is another one: %s", async (_name, props, grass, words) => {
  result = found([NEEDLES], { grass });
  await diagnose(props);
  if (words) expect(screen.getByRole("alert")).toHaveTextContent(words);
  else expect(screen.queryByRole("alert")).toBeNull();
});

it("sends termites and wood damage to an inspection", async () => {
  result = found([{ ...CHINCH, name: "Termite tubes", inspect: true }]);
  await diagnose({ line: "pest" });
  expect(screen.getByRole("alert")).toHaveTextContent("Confirm before treating or quoting.");
});

it.each([["nothing_wrong", "Nothing wrong in these photos."], ["unreadable", "Could not see enough. Take closer photos."]])("says when there is no finding: %s", async (shows, words) => {
  result = found([], { shows });
  await diagnose({ line: "lawn" });
  expect(screen.getByText(words)).toBeVisible();
});

it("reads a label and checks it for the job, and a gate code to copy", async () => {
  const text = { category: "label", name: "Weed Killer C", confidence: "medium", summary: "Look.", extractedText: "EPA Reg. No. 1-2", protocol: null, fieldGuidance: [], safetyNotes: ["Not on St. Augustine."] };
  result = found([], { shows: "label", text });
  await diagnose({ line: "lawn" });
  expect(rows("Likely")).toEqual(["Weed Killer CMedium"]);
  expect(rows("Safety")).toEqual(["Not on St. Augustine."]);
  await act(async () => { fireEvent.click(button("Check")); });
  expect(sent("/tech/snap-id/diagnose")[1]).toMatchObject({ line: "lawn", grassType: "st_augustine" });
  cleanup();
  result = found([], { shows: "gate_code", text: { ...text, category: "gate_code", name: "Gate code", extractedText: "4471#", safetyNotes: [] } });
  await diagnose({});
  expect(screen.getByText("4471#")).toBeVisible();
  expect(screen.queryByRole("region", { name: "Check for" })).toBeNull();
});

it("keeps the photos to try again when the read fails", async () => {
  answers["/tech/snap-id/diagnose"] = async () => reply({ error: "Could not read the photos. Try again." }, false);
  await diagnose({ line: "pest" });
  expect(screen.getByRole("alert")).toHaveTextContent("Could not read the photos. Try again.");
  expect(button("Diagnose")).toBeEnabled();
});

const DISPATCH = { id: "p1", name: "Dispatch Sprayable Wetting Agent", line: "", conditional: true, lawnDose: { dry: false, rate: { ratePer1000: 0.55, unit: "fl oz", galPer1000: 2 }, reason: "Dry spots only", conditions: [], required: ["Keep it off the walk."], notes: [], skip: null } };

it("shows our own mix for a lawn with no visit, for the grass picked, and never a customer's report", async () => {
  window.localStorage.clear();
  result = found([{ ...CHINCH, name: "Drought stress", problem: "dry_spots" }]);
  answers["/tech/snap-id/lawn-products?grass=st_augustine"] = async () => reply({ month: "Dec", products: [DISPATCH] });
  answers["/tech/snap-id/lawn-products?grass=zoysia"] = async () => reply({ month: "Dec", products: [] });
  await diagnose({ line: "lawn" });
  const mix = within(await screen.findByRole("heading", { name: "Use for dry spots" }).then((title) => title.closest("section")));
  // 0.55 fl oz in 2 gal is 1.1 fl oz in the 4 gal backpack.
  expect(mix.getByText(/^Add 1\.1 fl oz/)).toBeVisible();
  expect(mix.getByRole("alert")).toHaveTextContent("Keep it off the walk.");
  expect(screen.queryByText("Prospect")).toBeNull();
  expect(sent("/tech/lawn-diagnostic/analyze")).toEqual([]);
  fireEvent.change(screen.getByLabelText("Grass"), { target: { value: "zoysia" } });
  expect(await screen.findByText("Nothing in the Dec lawn program for it.")).toBeVisible();
  expect(screen.queryByText("Use for dry spots")).toBeNull();
});

// The label's warnings for a grass need it, and a second read is paid.
it.each([["the lawn's own grass", { line: "lawn", grass: "zoysia" }, "zoysia"], ["St. Augustine with no visit", { line: "lawn" }, "st_augustine"], ["no grass when the visit's is not known", { line: "lawn", grass: null }, ""]])("sends %s with the first read", async (_when, props, grassType) => {
  await diagnose(props);
  expect(sent("/tech/snap-id/diagnose")).toMatchObject([{ line: "lawn", grassType }]);
});

it("says when our products cannot be loaded", async () => {
  window.localStorage.clear();
  answers["/tech/snap-id/lawn-products?grass=st_augustine"] = async () => reply({}, false);
  await diagnose({ line: "lawn" });
  expect(await screen.findByText("Could not load the products.")).toBeVisible();
});

it("offers one photo as an example to the owner only", async () => {
  await diagnose({ line: "pest", canSaveExample: true });
  expect(button("Save example")).toBeVisible();
  cleanup();
  await diagnose({ line: "pest", canSaveExample: true }, "a", "b");
  expect(screen.queryByRole("button", { name: "Save example" })).toBeNull();
  cleanup();
  await diagnose({ line: "pest" });
  expect(screen.queryByRole("button", { name: "Save example" })).toBeNull();
});
