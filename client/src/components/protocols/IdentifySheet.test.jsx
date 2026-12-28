// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../lib/adminFetch";
import { fileToImagePart } from "../../utils/ibImages";
import IdentifySheet, { useIdentify } from "./IdentifySheet";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../../utils/ibImages", () => ({ fileToImagePart: vi.fn() }));

const PEST = {
  mode: "auto", category: "pest", name: "Ghost ants", scientificName: "Tapinoma melanocephalum", confidence: "high",
  summary: "Tiny ants with a dark head.", needsConfirmation: false, extractedText: null,
  protocol: {
    title: "Pest Control Protocol", notes: ["Rotate the active ingredient on a callback."], safetyRules: ["Keep people off until dry."],
    labelReminder: "Check the physical label before mixing.",
    approvedProducts: [
      { name: "Bait A", rate: "10 g/gal", sprayVolume: "1 gal per 1,000 sq ft", where: "Inside: cracks", limit: "Not for Pharaoh ants" },
      { name: "Spray B", rate: null, sprayVolume: "2 qt per 160 linear ft", where: null, limit: null },
    ],
  },
  fieldGuidance: ["Follow the trail."], safetyNotes: ["Keep bait away from repellents."],
};
const LABEL = {
  mode: "epa_jug", category: "label", name: "Weed Killer C", confidence: "high", summary: "Front label.", needsConfirmation: true,
  extractedText: "EPA Reg. No. 123-45", protocol: null, fieldGuidance: [], safetyNotes: ["Do not mix it for this stop."],
};
const reply = (body, ok = true) => ({ ok, json: async () => body });
const PART = { data: "abc=", mediaType: "image/jpeg", previewUrl: "data:image/jpeg;base64,abc=" };

let analyze;
beforeEach(() => {
  analyze = vi.fn(async () => reply({ ok: true, result: PEST }));
  fileToImagePart.mockReset().mockResolvedValue(PART);
  adminFetch.mockReset().mockImplementation(async (path, options) => (path === "/tech/snap-id/analyze" ? analyze(options.body)
    : reply({ subjects: [{ value: "ghost-ant", label: "Ghost ant", group: "Ants" }], suggested: "ghost-ant" })));
});
afterEach(cleanup);

const show = (props) => render(<IdentifySheet onClose={vi.fn()} {...props} />);
const button = (name) => screen.getByRole("button", { name });
const input = () => screen.getByLabelText("Photo to identify");
const photo = new File(["img"], "bug.jpg", { type: "image/jpeg" });
const choose = () => fireEvent.change(input(), { target: { files: [photo] } });
const card = (name) => within(screen.getByRole("region", { name }));
const cards = () => screen.getAllByRole("region").map((region) => region.getAttribute("aria-label"));
const sent = () => analyze.mock.calls.map(([body]) => body);

it.each([
  ["on", reply({ enabled: true, canSaveExample: true }), "yes, and saves examples"],
  ["switched off", reply({ enabled: false }), "no"],
  ["refused", reply({ error: "No" }, false), "no"],
])("is offered only where the server says it is on: %s", async (_name, answer, offered) => {
  adminFetch.mockResolvedValue(answer);
  function Offer() { const identify = useIdentify(); return <output>{identify ? `yes${identify.canSaveExample ? ", and saves examples" : ""}` : "no"}</output>; }
  render(<Offer />);
  await act(async () => {});
  expect(screen.getByRole("status")).toHaveTextContent(offered);
  expect(adminFetch).toHaveBeenCalledWith("/tech/snap-id", expect.anything());
});

it("opens the phone's camera or its photos from Take photo, and from what a row reads", async () => {
  show();
  const opened = vi.spyOn(input(), "click");
  // A capture attribute would take the photo library away on a phone.
  expect(input()).not.toHaveAttribute("capture");
  expect(input()).toHaveAttribute("accept", "image/*");
  for (const [name, mode] of [["Take photo", "auto"], ["Pest", "pest"], ["Weed or lawn", "weed_lawn"], ["Gate code", "gate_code"]]) {
    cleanup(); opened.mockRestore(); show();
    const click = vi.spyOn(input(), "click");
    fireEvent.click(button(name));
    expect(click).toHaveBeenCalledTimes(1);
    choose();
    await screen.findByText("Ghost ants");
    expect(sent().at(-1)).toEqual({ mode, image: { data: "abc=", mediaType: "image/jpeg" } });
  }
  expect(sent()).toHaveLength(4);
});

it("names the pest, what to check, the safety rules before our products and rates, and reads the photo once", async () => {
  show();
  choose();
  expect(await screen.findByText("Ghost ants")).toBeVisible();
  expect(cards()).toEqual(["Likely", "Check next", "Safety", "Pest Control Protocol", "Notes"]);
  expect(card("Likely").getByText("High")).toBeVisible();
  expect(card("Likely").getByText("Tapinoma melanocephalum")).toBeVisible();
  expect(card("Safety").getAllByRole("listitem").map((line) => line.textContent)).toEqual([
    "Keep bait away from repellents.", "Keep people off until dry.", "Check the physical label before mixing.",
  ]);
  expect(card("Pest Control Protocol").getAllByRole("listitem").map((line) => line.textContent)).toEqual([
    "Bait A10 g/gal (1 gal per 1,000 sq ft)Inside: cracksNot for Pharaoh ants", "Spray B2 qt per 160 linear ft",
  ]);
  expect(screen.queryByText(/Needs Adam/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Save example" })).toBeNull();
  expect(sent()).toHaveLength(1);
});

it("checks a label for the job and its grass, warns first, and checks the same photo again only on a tap", async () => {
  analyze.mockResolvedValue(reply({ ok: true, result: LABEL }));
  show({ line: "lawn" });
  fireEvent.click(button("Product label"));
  expect(screen.getByRole("combobox", { name: "Service" })).toHaveValue("lawn");
  expect(button("Check")).toBeDisabled();
  fireEvent.change(screen.getByRole("combobox", { name: "Grass type" }), { target: { value: "st_augustine" } });
  fireEvent.click(button("Check"));
  choose();
  expect(await screen.findByText("Weed Killer C")).toBeVisible();
  expect(screen.getByText("Needs Adam's look. Confirm before treating or quoting.")).toBeVisible();
  expect(cards()).toEqual(["Likely", "Safety", "Text", "Check for"]);
  fireEvent.change(screen.getByRole("combobox", { name: "Service" }), { target: { value: "pest" } });
  expect(screen.queryByRole("combobox", { name: "Grass type" })).toBeNull();
  expect(sent()).toHaveLength(1);
  fireEvent.click(button("Check"));
  await waitFor(() => expect(sent()).toHaveLength(2));
  const image = { data: "abc=", mediaType: "image/jpeg" };
  expect(sent()).toEqual([{ mode: "epa_jug", serviceType: "lawn", grassType: "st_augustine", image }, { mode: "epa_jug", serviceType: "pest", grassType: "", image }]);
  expect(await screen.findByText("Weed Killer C")).toBeVisible();
});

it("copies the text it read, and says when the phone refuses", async () => {
  analyze.mockResolvedValue(reply({ ok: true, result: { ...LABEL, category: "gate_code", extractedText: "#1234" } }));
  const writeText = vi.fn().mockResolvedValueOnce().mockRejectedValueOnce(new Error("no"));
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  show();
  choose();
  await screen.findByText("#1234");
  expect(screen.queryByRole("region", { name: "Check for" })).toBeNull();
  fireEvent.click(button("Copy"));
  fireEvent.click(await screen.findByRole("button", { name: "Copied" }));
  expect(await screen.findByRole("button", { name: "Not copied" })).toBeVisible();
  expect(writeText).toHaveBeenCalledWith("#1234");
  vi.unstubAllGlobals();
});

it("keeps the photo of a failed read for Retry, and says why", async () => {
  analyze.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(reply({ error: "Photo limit reached for this hour." }, false));
  show();
  choose();
  expect(await screen.findByText("Check your connection and try again.")).toBeVisible();
  fireEvent.click(button("Retry"));
  expect(await screen.findByText("Photo limit reached for this hour.")).toBeVisible();
  fireEvent.click(button("Retry"));
  expect(await screen.findByText("Ghost ants")).toBeVisible();
  expect(fileToImagePart).toHaveBeenCalledTimes(1);
  expect(sent()).toHaveLength(3);
});

it("says that a file is not a photo it can read, with nothing to send again", async () => {
  fileToImagePart.mockRejectedValue(new Error("That file is not a photo."));
  show();
  choose();
  expect(await screen.findByText("That file is not a photo.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(button("Pest")).toBeVisible();
  expect(sent()).toHaveLength(0);
});

it("shows the answer of the last photo only", async () => {
  const waiting = [];
  analyze.mockImplementation(() => new Promise((resolve) => { waiting.push(resolve); }));
  show();
  choose();
  await waitFor(() => expect(waiting).toHaveLength(1));
  choose();
  await waitFor(() => expect(waiting).toHaveLength(2));
  await act(async () => waiting[1](reply({ result: { ...PEST, name: "Second photo" } })));
  await act(async () => waiting[0](reply({ result: { ...PEST, name: "First photo" } })));
  expect(screen.getByText("Second photo")).toBeVisible();
  expect(screen.queryByText("First photo")).toBeNull();
});

it.each([["pest", true], ["gate_code", false]])("offers the owner to keep a %s photo as an example: %s", async (category, offered) => {
  analyze.mockResolvedValue(reply({ ok: true, result: { ...PEST, category } }));
  show({ canSaveExample: true });
  choose();
  await screen.findByText("Ghost ants");
  expect(screen.queryAllByRole("button", { name: "Save example" })).toHaveLength(offered ? 1 : 0);
  if (!offered) return;
  fireEvent.click(button("Save example"));
  const form = within(await screen.findByRole("dialog", { name: "Add a Pest ID photo" }));
  expect(await form.findByLabelText(/What the photo shows/)).toHaveValue("ghost-ant");
  fireEvent.click(form.getByRole("checkbox"));
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Saved. Approve it in Pest ID photos.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Save example" })).toBeNull();
  const [, { body }] = adminFetch.mock.calls.at(-1);
  expect(body.get("photo")).toBeInstanceOf(File);
});

it("with no signal Diagnose still opens for a login that has it, until that login signs out", async () => {
  const { clearStaffDeviceData } = await import("../../lib/adminAuth");
  const Tools = () => { const tools = useIdentify(); return <p>{tools === undefined ? "Loading" : `Diagnose ${Boolean(tools?.diagnose)}`}</p>; };
  const says = async (server) => { adminFetch.mockReset().mockImplementation(server); render(<Tools />); await act(async () => {}); const { textContent } = screen.getByText(/^Diagnose/); cleanup(); return textContent; };
  const offline = async () => { throw new TypeError("Failed to fetch"); };
  const gives = (diagnose) => async () => ({ ok: true, json: async () => ({ enabled: true, diagnose }) });
  localStorage.clear();
  expect(await says(offline)).toBe("Diagnose false");
  await says(gives(true));
  expect(await says(offline)).toBe("Diagnose true");
  await says(gives(false));
  expect(await says(offline)).toBe("Diagnose false");
  await says(gives(true));
  clearStaffDeviceData();
  expect(await says(offline)).toBe("Diagnose false");
});
