// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../lib/adminFetch";
import { fileToImagePart } from "../../utils/ibImages";
import DiagnoseSheet from "./DiagnoseSheet";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../../utils/ibImages", () => ({ fileToImagePart: vi.fn() }));

const CHINCH = { finding_id: "F1", name: "Chinch bugs", confidence: "high", severity: "moderate", customer_wording: "The sunny edge shows feeding marks.", confirmation_step: "Float test at the edge." };
const DRY = { finding_id: "F2", name: "Dry spots", confidence: "moderate", confirmation_step: "Check the sprinklers." };
const THATCH = { finding_id: "F3", name: "Thatch", confidence: "low", confirmation_step: "Check the sprinklers." };
const read = (findings) => ({ aiAvailable: true, diagnosisRunId: "run-1", reportContract: { diagnosis: { findings }, input_assessment: { photo_quality: "good", photo_limitations: ["No close-up"] } } });
const reply = (body, ok = true) => ({ ok, json: async () => body });
const ROOT = "/tech/lawn-diagnostic";

let answers;
beforeEach(() => {
  answers = { "/analyze": async () => reply(read([CHINCH, DRY, THATCH])), "": async () => reply({ id: "d1" }), "/d1/send": async () => reply({ url: "/lawn-report/abc" }), "/d1/lead": async () => reply({ leadId: "l1" }) };
  fileToImagePart.mockReset().mockImplementation(async (file) => {
    if (file.name.startsWith("broken")) throw new Error("Could not read that image.");
    return { data: `${file.name}-data`, mediaType: "image/jpeg", name: file.name, previewUrl: `data:image/jpeg;base64,${file.name}` };
  });
  adminFetch.mockReset().mockImplementation((path) => answers[path.slice(ROOT.length)]());
});
afterEach(cleanup);

const button = (name) => screen.getByRole("button", { name });
const add = async (...names) => {
  fireEvent.change(screen.getByLabelText("Photos to diagnose"), { target: { files: names.map((name) => new File(["x"], name, { type: "image/jpeg" })) } });
  await act(async () => {});
};
const photos = () => (screen.queryByRole("list", { name: "Photos" }) ? within(screen.getByRole("list", { name: "Photos" })).getAllByRole("img").map((img) => img.src.split(",")[1]) : []);
const rows = (name) => within(screen.getByRole("region", { name })).getAllByRole("listitem").map((row) => row.textContent);
const sent = (path) => adminFetch.mock.calls.filter(([url]) => url === ROOT + path).map(([, options]) => options.body);
const show = async (...names) => { const view = render(<DiagnoseSheet onClose={vi.fn()} />); if (names.length) await add(...names); return view; };
const diagnose = async () => { fireEvent.click(button("Diagnose")); await screen.findByRole("region", { name: "Likely" }); };
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

it("reads the photos together, once, and only when asked", async () => {
  await show("a", "b");
  expect(photos()).toEqual(["a", "b"]);
  expect(adminFetch).not.toHaveBeenCalled();
  await diagnose();
  expect(sent("/analyze")).toEqual([{ photos: [{ data: "a-data", mimeType: "image/jpeg" }, { data: "b-data", mimeType: "image/jpeg" }] }]);
  expect(rows("Likely")).toEqual(["Chinch bugsHigh", "Dry spotsMedium", "ThatchLow"]);
  expect(rows("Check next")).toEqual(["Float test at the edge.", "Check the sprinklers."]);
  expect(screen.queryByRole("button", { name: "Diagnose" })).toBeNull();
});

it("opens a finding to what the customer can be told, when there is something to tell", async () => {
  await show("a");
  await diagnose();
  expect(screen.queryByText(CHINCH.customer_wording)).toBeNull();
  fireEvent.click(button(/^Chinch bugs/));
  expect(screen.getByText(CHINCH.customer_wording)).toBeVisible();
  expect(screen.queryByRole("button", { name: /^Dry spots/ })).toBeNull();
});

it("drops the answer with another photo or one less, because it is for those photos", async () => {
  await show("a", "b");
  await diagnose();
  await add("c");
  expect(photos()).toEqual(["a", "b", "c"]);
  expect(screen.queryByRole("region", { name: "Likely" })).toBeNull();
  await diagnose();
  expect(sent("/analyze")[1].photos).toHaveLength(3);
  // An × in its corner, so no word on it.
  expect(button("Remove photo 2").textContent).toBe("");
  fireEvent.click(button("Remove photo 2"));
  expect(photos()).toEqual(["a", "c"]);
  expect(screen.queryByRole("region", { name: "Likely" })).toBeNull();
  expect(button("Diagnose")).toBeEnabled();
});

it("takes five photos at most, and leaves out one that cannot be opened", async () => {
  await show("a", "broken", "b");
  expect(photos()).toEqual(["a", "b"]);
  expect(screen.getByRole("alert")).toHaveTextContent("Could not open every photo.");
  await add("c", "d", "e", "f");
  expect(photos()).toEqual(["a", "b", "c", "d", "e"]);
  expect(screen.getByRole("alert")).toHaveTextContent("Only 5 photos at a time.");
  expect(screen.queryByRole("button", { name: "Add photo" })).toBeNull();
});

it.each([
  ["the connection is lost", async () => { throw new TypeError("Failed to fetch"); }, "Check your connection and try again."],
  ["the server says no", async () => reply({ error: "At most 5 photos" }, false), "At most 5 photos"],
  ["nobody read them", async () => reply({ ...read([]), aiAvailable: false }), "Could not read the photos. Try again."],
])("keeps the photos to try again when %s", async (_name, answer, words) => {
  const works = answers["/analyze"];
  answers["/analyze"] = answer;
  await show("a");
  fireEvent.click(button("Diagnose"));
  expect(await screen.findByRole("alert")).toHaveTextContent(words);
  expect(screen.queryByText("No clear finding in these photos.")).toBeNull();
  answers["/analyze"] = works;
  await diagnose();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("says when nothing in the photos is clear", async () => {
  answers["/analyze"] = async () => reply(read([]));
  await show("a");
  fireEvent.click(button("Diagnose"));
  expect(await screen.findByText("No clear finding in these photos.")).toBeVisible();
  expect(screen.queryByRole("region", { name: "Check next" })).toBeNull();
});

it("takes no other photo while it reads", async () => {
  let done;
  answers["/analyze"] = () => new Promise((resolve) => { done = () => resolve(reply(read([CHINCH]))); });
  await show("a");
  fireEvent.click(button("Diagnose"));
  expect(button("Reading")).toBeDisabled();
  expect(button("Add photo")).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Remove photo 1" })).toBeNull();
  await act(async () => done());
  expect(rows("Likely")).toEqual(["Chinch bugsHigh"]);
});

it("makes a link for a prospect from what was read, and saves the diagnosis once", async () => {
  await show("a", "b");
  await diagnose();
  fireEvent.click(button("Prospect"));
  type("Name", "Sample Person");
  fireEvent.click(button("Get link"));
  expect(screen.getByRole("alert")).toHaveTextContent("Enter a name, and an email or an address.");
  expect(sent("")).toEqual([]);
  answers["/d1/send"] = async () => reply({ error: "Busy" }, false);
  type("Address", " 1 Sample St ");
  type("City", "Bradenton");
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(button("Get link"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Busy");
  answers["/d1/send"] = async () => reply({ url: "/lawn-report/abc" });
  fireEvent.click(button("Get link"));
  expect(await screen.findByText(`${window.location.origin}/lawn-report/abc`)).toBeVisible();
  const to = { contact: { name: "Sample Person" }, address: { line1: "1 Sample St", city: "Bradenton" } };
  expect(sent("")).toEqual([{
    mode: "prospect", findings: [CHINCH, DRY, THATCH], appliedProducts: [], compliance: {}, diagnosisRunId: "run-1", ...to,
    photos: [{ photo_id: expect.any(String), quality: "good", limitations: ["No close-up"] }, { photo_id: expect.any(String), quality: "good", limitations: ["No close-up"] }],
  }]);
  expect(sent("/d1/send")).toEqual([to, to]);
  // Another person needs a link of their own.
  type("Name", "Other Person");
  expect(screen.queryByText(/lawn-report/)).toBeNull();
});

it("saves a lead once, with any way to reach the person", async () => {
  await show("a");
  await diagnose();
  fireEvent.click(button("Prospect"));
  type("City", "Venice");
  fireEvent.click(button("Save lead"));
  expect(screen.getByRole("alert")).toHaveTextContent("Enter a name, an email or a phone.");
  type("Phone", "9415550100");
  fireEvent.click(button("Save lead"));
  await waitFor(() => expect(button("Lead saved")).toBeDisabled());
  expect(sent("/d1/lead")).toEqual([{ contact: { phone: "9415550100" }, address: { city: "Venice" } }]);
});
