// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../lib/adminFetch";
import { adminFetch as sendForm } from "../../utils/admin-fetch";
import { visitPicks, visitRate } from "../../lib/visit-rates";
import { fileToImagePart } from "../../utils/ibImages";
import PhotoDiagnosis from "./PhotoDiagnosis";

const setCount = vi.fn();
vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../../utils/ibImages", () => ({ fileToImagePart: vi.fn() }));
vi.mock("../schedule/StockOrders", () => ({ useStockOrders: () => ({ isAdmin: true, setCount, stateOf: ({ order }) => ({ order, busy: false, error: "" }) }) }));

const ORDER = { orderSize: { key: "k", label: "1 tube" }, onList: null, request: null };
const GHOST = { slug: "ghost-ant", name: "Ghost Ant", note: "Dark head, pale body and legs", photo: null, safety: null, answer: {
  answer: "use", where: "Along the trail.", never: "Never spray on or near the bait.", better: null,
  use: { products: [{ id: "GEL", name: "Advion Ant Bait Gel", order: ORDER }], amount: "0.5 g per spot along the trail", repeat: null, limits: "Not on food surfaces", grass: [] },
} };
const FIRE = { slug: "fire-ant", name: "Fire Ant", note: "Fluffy mound", photo: null, safety: "Stings burn.", answer: {
  answer: "use", where: "Around the mound.", never: null, better: null,
  use: { products: [{ id: "BAIT", name: "Advion Fire Ant Bait", order: null }], amount: "0.55 oz (15.5 g) per 1,000 sq ft", repeat: null, limits: null, grass: [] },
} };
const PHARAOH = { slug: "pharaoh-ant", name: "Pharaoh Ant", note: "Yellow all over", photo: null, safety: null, answer: { answer: "adam" } };
const reply = (body, ok = true) => ({ ok, json: async () => body });

let result;
let answers;
beforeEach(() => {
  localStorage.clear();
  setCount.mockReset();
  sendForm.mockReset().mockResolvedValue({ id: "ask" });
  result = { shows: "problem", grass: "unknown", lawnGrass: null, text: null, check: "Look at the body color", open: null, rows: [GHOST, PHARAOH] };
  answers = {
    "/tech/snap-id/read": async () => reply({ id: "r1", readAt: "2026-12-27T12:00:00Z", result }),
    "/tech/snap-id/read/r1": async () => reply({ ok: true }),
    "/tech/office-chat": async () => reply({ message: {} }),
  };
  fileToImagePart.mockReset().mockImplementation(async (file) => ({ data: `${file.name}-data`, mediaType: "image/jpeg", previewUrl: "data:image/jpeg;base64,x" }));
  adminFetch.mockReset().mockImplementation(async (path) => (answers[path] ? answers[path]() : reply({}, false)));
});
afterEach(cleanup);

const button = (name) => screen.getByRole("button", { name });
const tap = (name) => act(async () => { fireEvent.click(button(name)); });
const sent = (path) => adminFetch.mock.calls.filter(([url]) => url === path).map(([, options]) => options.body);
async function diagnose(props, ...names) {
  render(<PhotoDiagnosis onClose={vi.fn()} {...props} />);
  fireEvent.change(screen.getByLabelText("Photos to diagnose"), { target: { files: (names.length ? names : ["a"]).map((name) => new File(["x"], name, { type: "image/jpeg" })) } });
  await act(async () => {});
  await tap("Diagnose");
}

it("reads all the photos once, then shows one thing to check and the names, with Not sure last", async () => {
  await diagnose({ line: "pest", visitId: "v1" }, "a", "b");
  expect(sent("/tech/snap-id/read")).toEqual([{ line: "pest", grassType: "", visitId: "v1", images: [{ data: "a-data", mediaType: "image/jpeg" }, { data: "b-data", mediaType: "image/jpeg" }] }]);
  expect(screen.getByRole("heading", { name: "Look at the body color" })).toBeVisible();
  expect(screen.getAllByRole("listitem").map((row) => row.textContent).filter(Boolean)).toEqual(["Ghost AntDark head, pale body and legs", "Pharaoh AntYellow all over", "Not sure"]);
  expect(screen.queryByText(/Advion/)).toBeNull();
});

it("a tapped name opens what to do, and the first tap is timed", async () => {
  await diagnose({ line: "pest", visitId: "v1" });
  await tap(/^Ghost Ant/);
  for (const words of ["0.5 g per spot along the trail", "Along the trail.", "Never spray on or near the bait.", "Limits: Not on food surfaces"]) expect(screen.getByText(words)).toBeVisible();
  await tap(/^Pharaoh Ant/);
  expect(screen.queryByText("Along the trail.")).toBeNull();
  expect(sent("/tech/snap-id/read/r1")).toEqual([{ tapped: "ghost-ant", seconds: expect.any(Number) }, { tapped: "pharaoh-ant" }]);
});

it("opens by itself only the one the server says", async () => {
  result.open = "ghost-ant";
  await diagnose({ line: "pest", visitId: "v1" });
  expect(screen.getByText("Along the trail.")).toBeVisible();
  expect(sent("/tech/snap-id/read/r1")).toEqual([]);
});

it("Use puts the product on the visit's finish screen, and a second tap takes it back", async () => {
  await diagnose({ line: "pest", visitId: "v1" });
  await tap(/^Ghost Ant/);
  await tap("Use");
  expect(visitPicks("v1", "pest")).toEqual(["gel"]);
  expect(sent("/tech/snap-id/read/r1").at(-1)).toEqual({ used: ["ghost-ant"] });
  await tap("Added");
  expect(visitPicks("v1", "pest")).toEqual([]);
  expect(sent("/tech/snap-id/read/r1").at(-1)).toEqual({ used: [] });
});

it("Use never changes the strength the visit was mixed at", async () => {
  result.rows = [FIRE];
  await diagnose({ line: "pest", visitId: "v1" });
  await tap(/^Fire Ant/);
  await tap("Use");
  expect(visitPicks("v1", "pest")).toEqual(["bait"]);
  expect(visitRate("v1", "BAIT")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Order/ })).toBeNull(); // nothing to order it with
});

it("off a visit there is Order and no Use", async () => {
  await diagnose({ line: "pest" });
  await tap(/^Ghost Ant/);
  expect(screen.queryByRole("button", { name: "Use" })).toBeNull();
  await tap("Order Advion Ant Bait Gel");
  expect(setCount).toHaveBeenCalledWith(expect.objectContaining({ productId: "GEL", ordersReadAt: "2026-12-27T12:00:00Z" }), ORDER, 1);
});

const FLOWZONE = { key: "backpack_sprayer", name: "FlowZone backpack", flow: "Up to 1.12 gal/min", photo: null, asked: null };
const DUSTER = { key: "bulb_duster", name: "Bulb duster", note: "With the extension", photo: null, asked: null, missing: true };
const geared = (row, ...gear) => ({ ...row, answer: { ...row.answer, gear } });
const asks = () => sendForm.mock.calls.map(([path, { method, body }]) => [path, method, Object.fromEntries(body)]);

it("shows the equipment we have, either one where two do it, with nothing to order", async () => {
  result.rows = [geared(GHOST, FLOWZONE, { ...FLOWZONE, key: "bg_sprayer", name: "B&G sprayer", flow: "Large pin" })];
  await diagnose({ line: "pest", isAdmin: true });
  await tap(/^Ghost Ant/);
  expect(within(screen.getByRole("list", { name: "Equipment" })).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["FlowZone backpack", "or B&G sprayer"]);
  expect(screen.queryByRole("button", { name: /^Order (FlowZone|B&G)/ })).toBeNull();
});

it("orders equipment we do not have, once, and still says so when the row is opened again", async () => {
  result.rows = [geared(GHOST, DUSTER)];
  await diagnose({ line: "pest", isAdmin: true });
  await tap(/^Ghost Ant/);
  expect(screen.getByText("Not in Equipment")).toBeVisible();
  await tap("Order Bulb duster");
  expect(asks()).toEqual([["/admin/inventory/item-asks", "POST", { clientId: expect.any(String), name: "Bulb duster", kind: "equipment", quantity: "1", reason: "From Diagnose" }]]);
  await tap(/^Ghost Ant/);
  await tap(/^Ghost Ant/);
  expect(screen.getByText("On the list")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Order Bulb duster" })).toBeNull();
});

it("a technician asks for it, and one that does not go can be sent again as the same ask", async () => {
  result.rows = [geared(GHOST, DUSTER)];
  sendForm.mockRejectedValueOnce(new Error("offline"));
  await diagnose({ line: "pest" });
  await tap(/^Ghost Ant/);
  await tap("Ask Bulb duster");
  expect(screen.getByRole("alert")).toHaveTextContent("Not sent. Check your signal and try again.");
  await tap(/^Ghost Ant/); // closed and opened again: its answer may only have been lost on the way back
  await tap(/^Ghost Ant/);
  await tap("Ask Bulb duster");
  expect(screen.getByText("Asked")).toBeVisible();
  const [first, second] = asks().map(([, , fields]) => fields.clientId);
  expect(second).toBe(first);
});

it("a better product with no stock unit is ordered by its name", async () => {
  const better = { line: "Works better.", products: [{ id: "K", name: "Kieserite", order: { orderSize: null, onList: null, byName: true } }], amount: "3 lb per palm", grass: [] };
  result.rows = [{ ...GHOST, answer: { ...GHOST.answer, better } }];
  await diagnose({ line: "pest", isAdmin: true });
  await tap(/^Ghost Ant/);
  await tap("Order Kieserite");
  expect(asks()[0][2]).toMatchObject({ name: "Kieserite", kind: "product", quantity: "1" });
  expect(setCount).not.toHaveBeenCalled();
});

it("a yearly limit reached is said beside the product, and Use stays", async () => {
  result.rows = [{ ...FIRE, answer: { ...FIRE.answer, use: { ...FIRE.answer.use, products: [{ ...FIRE.answer.use.products[0], yearUse: { text: "1 of 1 used", alert: "Yearly limit reached.", details: [] } }] } } }];
  await diagnose({ line: "pest", visitId: "v1" });
  await tap(/^Fire Ant/);
  expect(screen.getByText("1 of 1 used. Yearly limit reached.")).toBeVisible();
  expect(button("Use")).toBeEnabled();
});

it("any other warning in the library shows once its row is opened", async () => {
  result.rows = [{ ...PHARAOH, caution: "It can bite." }];
  await diagnose({ line: "pest" });
  expect(screen.queryByText("It can bite.")).toBeNull();
  await tap(/^Pharaoh Ant/);
  expect(screen.getByText("It can bite.")).toBeVisible();
});

it("Ask Adam sends a technician's photos and the name to Message office", async () => {
  await diagnose({ line: "pest", visitId: "v1" });
  await tap(/^Pharaoh Ant/);
  expect(screen.getByText("Do not treat or quote it. Finish the visit.")).toBeVisible();
  await tap("Ask Adam");
  const [form] = sent("/tech/office-chat");
  expect([form.get("body"), form.get("stopKey"), form.getAll("photos").length]).toEqual(["Diagnose: Pharaoh Ant", "row:v1", 1]);
  expect(screen.getByRole("status")).toHaveTextContent("Sent to Adam");
});

it("Ask Adam that does not go says so and can be sent again", async () => {
  answers["/tech/office-chat"] = async () => reply({}, false);
  await diagnose({ line: "pest" });
  await tap("Not sure");
  await tap("Ask Adam");
  expect(screen.getByRole("alert")).toHaveTextContent("Not sent. Try again.");
  expect(button("Ask Adam")).toBeEnabled();
});

it("on the owner's login it reads Save, and sends no message", async () => {
  await diagnose({ line: "pest", isAdmin: true });
  await tap("Not sure");
  await tap("Save");
  expect(screen.getByRole("status")).toHaveTextContent("Saved");
  expect(sent("/tech/snap-id/read/r1").at(-1)).toEqual({ ownerSlug: "not-sure" });
  expect(sent("/tech/office-chat")).toEqual([]);
});

it("the owner can save any name without using its product, and a technician is not offered it", async () => {
  await diagnose({ line: "pest", visitId: "v1", isAdmin: true });
  await tap(/^Ghost Ant/);
  await tap("Save");
  expect(screen.getByRole("status")).toHaveTextContent("Saved");
  expect(sent("/tech/snap-id/read/r1").at(-1)).toEqual({ ownerSlug: "ghost-ant" });
  expect(visitPicks("v1", "pest")).toEqual([]);
  cleanup();
  await diagnose({ line: "pest", visitId: "v1" });
  await tap(/^Ghost Ant/);
  expect(screen.queryByRole("button", { name: /^(Save|Ask Adam)$/ })).toBeNull();
});

it("a read that was not kept says so to the owner, with nothing to tap that cannot work", async () => {
  answers["/tech/snap-id/read"] = async () => reply({ id: null, readAt: "2026-12-27T12:00:00Z", result });
  await diagnose({ line: "pest", isAdmin: true });
  await tap("Not sure");
  expect(screen.getByRole("alert")).toHaveTextContent("This read was not saved.");
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
});

it("something that stings shows its warning by name whatever is tapped", async () => {
  result.rows = [FIRE, GHOST];
  await diagnose({ line: "pest" });
  expect(screen.getByRole("alert")).toHaveTextContent("Fire Ant: Stings burn.");
});

it.each([
  ["another grass than the answers are for", { line: "lawn" }, "bahia", "Check the grass. It looks like Bahia."],
  ["more than one grass", { line: "lawn" }, "mixed", "Check the grass. It looks like more than one kind."],
  ["the same grass", { line: "lawn" }, "st_augustine", null],
  ["a grass that cannot be told", { line: "lawn" }, "unknown", null],
  ["a lawn behind a pest", { line: "pest" }, "bahia", null],
])("warns about the grass only when it is another one: %s", async (_name, props, grass, words) => {
  Object.assign(result, { grass, lawnGrass: props.line === "lawn" ? "st_augustine" : null });
  await diagnose(props);
  if (words) expect(screen.getByRole("alert")).toHaveTextContent(words);
  else expect(screen.queryByRole("alert")).toBeNull();
});

it("with five photos there is no room for another, so one can still come off, and nothing is read again by itself", async () => {
  await diagnose({ line: "pest" }, "a", "b", "c", "d", "e");
  expect(screen.queryByRole("button", { name: "Add photo" })).toBeNull();
  await tap("Remove photo 2");
  expect(button("Add photo")).toBeEnabled();
  expect(button("Diagnose")).toBeEnabled();
  expect(sent("/tech/snap-id/read")).toHaveLength(1);
});

it("a wrong photo comes off after a read, and nothing is read again by itself", async () => {
  await diagnose({ line: "pest" }, "a", "b");
  await tap("Remove photo 2");
  expect(screen.queryByRole("button", { name: "Not sure" })).toBeNull();
  expect(button("Diagnose")).toBeEnabled();
  expect(sent("/tech/snap-id/read")).toHaveLength(1);
});

it("the only photo comes off after a read too", async () => {
  await diagnose({ line: "pest" });
  await tap("Remove photo 1");
  expect(screen.queryByRole("img")).toBeNull();
  expect(button("Add photo")).toBeEnabled();
});

it("two names with one product: taking it back under either takes it off both", async () => {
  result.rows = [GHOST, { ...GHOST, slug: "white-footed-ant", name: "White-footed Ant" }];
  await diagnose({ line: "pest", visitId: "v1" });
  await tap(/^Ghost Ant/);
  await tap("Use");
  await tap(/^White-footed Ant/);
  await tap("Added");
  expect(sent("/tech/snap-id/read/r1").at(-1)).toEqual({ used: [] });
});

it("notes go one at a time, so an undo never lands before its Use", async () => {
  let land;
  await diagnose({ line: "pest", visitId: "v1" });
  await tap(/^Ghost Ant/);
  answers["/tech/snap-id/read/r1"] = () => new Promise((resolve) => { land = () => resolve(reply({ ok: true })); });
  await tap("Use");
  await tap("Added");
  expect(sent("/tech/snap-id/read/r1").at(-1)).toEqual({ used: ["ghost-ant"] });
  answers["/tech/snap-id/read/r1"] = async () => reply({ ok: true });
  await act(async () => { land(); });
  expect(sent("/tech/snap-id/read/r1").at(-1)).toEqual({ used: [] });
});

it("nothing on the list, nothing wrong and too dark each still end in Not sure", async () => {
  Object.assign(result, { rows: [], check: null });
  await diagnose({ line: "pest" });
  expect(screen.getByRole("heading", { name: "Nothing on the list fits" })).toBeVisible();
  cleanup();
  result.shows = "nothing_wrong";
  await diagnose({ line: "pest" });
  expect(screen.getByText("Nothing wrong in these photos.")).toBeVisible();
  cleanup();
  result.shows = "unreadable";
  await diagnose({ line: "pest" });
  expect(screen.getByRole("alert")).toHaveTextContent("Could not see enough. Take closer photos.");
  expect(button("Not sure")).toBeVisible();
});

it("a label is read with its text and can be checked for a job", async () => {
  Object.assign(result, { shows: "label", rows: [], pickJob: { line: null, grassType: null }, text: { category: "label", name: "LESCO Crosscheck Plus", confidence: "medium", extractedText: "EPA Reg. No. 10404-120", safetyNotes: [], fieldGuidance: [] } });
  await diagnose({ line: "pest" });
  expect(screen.getByText("LESCO Crosscheck Plus")).toBeVisible();
  expect(within(screen.getByRole("region", { name: "Check for" })).getByRole("button", { name: "Check" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Not sure" })).toBeNull();
});

it("on a visit a label is read for that visit, with no other job to pick", async () => {
  Object.assign(result, { shows: "label", rows: [], text: { category: "label", name: "LESCO Crosscheck Plus", confidence: "medium", extractedText: "EPA Reg. No. 10404-120", safetyNotes: [], fieldGuidance: [] } });
  await diagnose({ line: "pest", visitId: "v1" });
  expect(screen.getByText("LESCO Crosscheck Plus")).toBeVisible();
  expect(screen.queryByRole("region", { name: "Check for" })).toBeNull();
});

it("on a lawn whose grass is not on file a label waits for the grass, and is checked with it", async () => {
  Object.assign(result, { shows: "label", rows: [], pickJob: { line: "lawn", grassType: null }, text: { category: "label", name: "LESCO Crosscheck Plus", confidence: "medium", extractedText: "EPA Reg. No. 10404-120", safetyNotes: [], fieldGuidance: [] } });
  await diagnose({ line: "lawn", visitId: "v1" });
  expect(button("Check")).toBeDisabled();
  expect(screen.queryByLabelText("Service")).toBeNull(); // the stop says it is a lawn
  fireEvent.change(screen.getByLabelText("Grass type"), { target: { value: "bahia" } });
  await tap("Check");
  const { body } = adminFetch.mock.lastCall[1];
  expect(body).toMatchObject({ visitId: "v1", label: { name: "LESCO Crosscheck Plus", text: "EPA Reg. No. 10404-120" }, labelJob: { line: "lawn", grassType: "bahia" } });
  expect(body).not.toHaveProperty("images"); // the words already read, so no second paid read
  answers["/tech/snap-id/read"] = async () => reply({ error: "Try again." }, false);
  await tap("Check");
  expect(screen.getByRole("alert")).toHaveTextContent("Try again.");
  expect(screen.getByText("LESCO Crosscheck Plus")).toBeVisible(); // still there to check again
});

it("another photo drops the answer; a read that failed keeps the photos", async () => {
  await diagnose({ line: "pest" });
  fireEvent.change(screen.getByLabelText("Photos to diagnose"), { target: { files: [new File(["x"], "b")] } });
  await act(async () => {});
  expect(screen.queryByRole("button", { name: "Not sure" })).toBeNull();
  answers["/tech/snap-id/read"] = async () => reply({ error: "Could not read the photos. Try again." }, false);
  await tap("Diagnose");
  expect(screen.getByRole("alert")).toHaveTextContent("Could not read the photos. Try again.");
  expect(screen.getAllByRole("img")).toHaveLength(2);
});

const noSignal = async () => { throw new TypeError("Failed to fetch"); };
const WAITS = "No signal. The photos wait on this phone. Open Diagnose here again to read them.";
const signalBack = () => act(async () => { answers["/tech/snap-id/read"] = async () => reply({ id: "r1", readAt: "2026-12-27T12:00:00Z", result }); window.dispatchEvent(new Event("online")); });
const reads = () => sent("/tech/snap-id/read").length;

it("with no signal the photos wait, and are read once when it is back", async () => {
  answers["/tech/snap-id/read"] = noSignal;
  await diagnose({ line: "pest", visitId: "wait-1" }, "a", "b");
  expect(screen.getByRole("alert")).toHaveTextContent(WAITS);
  await signalBack();
  expect(await screen.findByRole("button", { name: /^Ghost Ant/ })).toBeVisible();
  expect(sent("/tech/snap-id/read")[1]).toEqual(sent("/tech/snap-id/read")[0]);
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(reads()).toBe(2);
});

it("photos left waiting are read when Diagnose is next opened on that visit, and on no other", async () => {
  answers["/tech/snap-id/read"] = noSignal;
  await diagnose({ line: "pest", visitId: "wait-2" });
  cleanup();
  await signalBack();
  render(<PhotoDiagnosis line="pest" visitId="wait-3" onClose={vi.fn()} />);
  await act(async () => {});
  expect(reads()).toBe(1);
  cleanup();
  render(<PhotoDiagnosis line="pest" visitId="wait-2" onClose={vi.fn()} />);
  expect(await screen.findByRole("button", { name: /^Ghost Ant/ })).toBeVisible();
  expect(screen.getByAltText("Photo 1")).toBeVisible();
  cleanup();
  render(<PhotoDiagnosis line="pest" visitId="wait-2" onClose={vi.fn()} />);
  await act(async () => {});
  expect(reads()).toBe(2); // read once, so nothing waits any more
});

it("another login never gets photos left waiting, and one taken off is not read", async () => {
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "adam" }));
  answers["/tech/snap-id/read"] = noSignal;
  await diagnose({ line: "pest", visitId: "wait-4" });
  cleanup();
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "matt" }));
  await signalBack();
  render(<PhotoDiagnosis line="pest" visitId="wait-4" onClose={vi.fn()} />);
  await act(async () => {});
  expect(reads()).toBe(1);
  cleanup();
  answers["/tech/snap-id/read"] = noSignal;
  await diagnose({ line: "pest", visitId: "wait-5" });
  await tap("Remove photo 1");
  await signalBack();
  expect(reads()).toBe(2);
});

it("a read the server refused does not wait: it was no signal problem", async () => {
  answers["/tech/snap-id/read"] = async () => reply({ error: "Could not read the photos. Try again." }, false);
  await diagnose({ line: "pest", visitId: "wait-6" });
  await signalBack();
  expect(reads()).toBe(1);
});

it("waiting photos the server then refuses are not sent again without a tap, unless the sign-in ran out", async () => {
  const reopen = async (visitId) => { cleanup(); render(<PhotoDiagnosis line="pest" visitId={visitId} onClose={vi.fn()} />); await act(async () => {}); };
  const refuse = (status) => { answers["/tech/snap-id/read"] = async () => ({ ...reply({ error: "Not now." }, false), status }); };
  answers["/tech/snap-id/read"] = noSignal;
  await diagnose({ line: "pest", visitId: "wait-7" });
  refuse(503);
  await reopen("wait-7");
  expect(await screen.findByRole("alert")).toHaveTextContent("Not now.");
  expect(screen.getByAltText("Photo 1")).toBeVisible(); // still there for a tap
  await act(async () => { window.dispatchEvent(new Event("online")); });
  await reopen("wait-7");
  expect(reads()).toBe(2);
  cleanup();
  answers["/tech/snap-id/read"] = noSignal;
  await diagnose({ line: "pest", visitId: "wait-8" });
  refuse(401);
  await reopen("wait-8");
  await reopen("wait-8");
  expect(reads()).toBe(5);
});

it("photos stay with the login that sent them when it signs out before the read fails", async () => {
  const login = (id) => localStorage.setItem("waves_admin_user", JSON.stringify({ id }));
  let fail;
  login("adam");
  answers["/tech/snap-id/read"] = () => new Promise((_ok, no) => { fail = () => no(new TypeError("Failed to fetch")); });
  await diagnose({ line: "pest", visitId: "wait-9" });
  login("matt");
  await act(async () => { fail(); });
  cleanup();
  await signalBack();
  render(<PhotoDiagnosis line="pest" visitId="wait-9" onClose={vi.fn()} />);
  await act(async () => {});
  expect(reads()).toBe(1);
  cleanup();
  login("adam");
  render(<PhotoDiagnosis line="pest" visitId="wait-9" onClose={vi.fn()} />);
  expect(await screen.findByRole("button", { name: /^Ghost Ant/ })).toBeVisible();
});
