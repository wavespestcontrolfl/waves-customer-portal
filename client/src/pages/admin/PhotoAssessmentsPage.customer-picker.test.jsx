// @vitest-environment jsdom
// New assessment: staff can tie the assessment to an existing customer when
// it is created. A picked customer goes to the server by id, which then reads
// the customer's own contact details; with nobody picked the typed contact is
// sent as before.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PhotoAssessmentsPage from "./PhotoAssessmentsPage";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../lib/adminFetch", () => ({ adminFetch }));
// The customer search reads parsed answers through the shared helper.
vi.mock("../../utils/admin-fetch", async (original) => ({
  ...(await original()),
  adminFetch: async (...args) => {
    const reply = await adminFetch(...args);
    if (!reply.ok) throw new Error("refused");
    return reply.json();
  },
}));
vi.mock("../../components/dashboard/ChartsTab", () => ({ default: () => null }));

const CUSTOMER = {
  id: "cccccccc-0000-4000-8000-000000000003", firstName: "Synthetic", lastName: "Customer",
  phone: "+19415550142", email: "synthetic@example.invalid", address: "100 Example Court, Venice, FL 34285", city: "Venice",
};
const SOUND_ALIKE = { ...CUSTOMER, id: "dddddddd-0000-4000-8000-000000000004", lastName: "Custimer", approximate: true };
const ok = (body, status = 200) => ({ ok: true, status, json: async () => body });

// Every create the dialog sends, and every other read the page makes.
let created;
let photoCards;
function route(customers = () => ok({ customers: [CUSTOMER] }), record = null) {
  created = [];
  adminFetch.mockImplementation(async (path, options = {}) => {
    if (path.startsWith("/admin/customers?")) return customers(path);
    if (path === `/admin/customers/${CUSTOMER.id}/new-sod`) return ok({ newSod: { holdLines: [], record: record || {} } });
    if (options.method === "POST") {
      created.push({ path, body: options.body });
      return ok({ success: true, id: "aaaaaaaa-0000-4000-8000-000000000001", type: "lawn" }, 201);
    }
    if (path.startsWith("/admin/photo-assessments?")) return ok({ assessments: [], gates: { lawn: false, pest: false, photo_cards: photoCards } });
    return ok({});
  });
}

beforeEach(() => {
  photoCards = false;
  // The dialog resizes each photo in a canvas before it sends.
  vi.stubGlobal("Image", class { set src(_url) { this.width = 8; this.height = 8; queueMicrotask(() => this.onload()); } });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: () => {} });
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,QUJD");
});
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function openDialogWithPhoto() {
  render(<MemoryRouter><PhotoAssessmentsPage /></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", { name: "New assessment" }));
  fireEvent.change(document.querySelector('input[type="file"]'), {
    target: { files: [new File(["x"], "lawn.jpg", { type: "image/jpeg" })] },
  });
}
const customerSearch = () => screen.queryByRole("searchbox", { name: "Search customers by name, phone, email…" });
async function pickCustomer() {
  fireEvent.change(customerSearch(), { target: { value: "Synth" } });
  fireEvent.click(await screen.findByRole("button", { name: /Synthetic Customer/ }));
}
async function runAnalysis() {
  fireEvent.click(screen.getByRole("button", { name: "Run analysis" }));
  await waitFor(() => expect(created).toHaveLength(1));
  return created[0];
}

it("a picked customer is sent by id with no typed contact, and the dialog shows who was picked", async () => {
  route();
  await openDialogWithPhoto();
  await pickCustomer();
  expect(adminFetch).toHaveBeenCalledWith("/admin/customers?search=Synth&suggest=1&view=compact&limit=100&page=1", expect.anything());

  // The pick replaces the search and the typed-contact fields.
  expect(screen.getByText("Synthetic Customer")).toBeInTheDocument();
  expect(screen.getByText("(941) 555-0142 · 100 Example Court, Venice, FL 34285")).toBeInTheDocument();
  expect(customerSearch()).not.toBeInTheDocument();
  expect(screen.queryByPlaceholderText("First name")).not.toBeInTheDocument();

  const sent = await runAnalysis();
  expect(sent.path).toBe("/admin/photo-assessments/lawn");
  expect(sent.body.customer_id).toBe(CUSTOMER.id);
  expect(sent.body).not.toHaveProperty("contact");
  expect(sent.body.photos).toEqual([{ data: "QUJD", mimeType: "image/jpeg" }]);
});

it("Change goes back to the search, and the typed contact is sent instead of the customer", async () => {
  route();
  await openDialogWithPhoto();
  await pickCustomer();
  fireEvent.click(screen.getByRole("button", { name: "Change" }));
  expect(customerSearch()).toBeInTheDocument();

  fireEvent.change(screen.getByPlaceholderText("First name"), { target: { value: "Robin" } });
  fireEvent.change(screen.getByPlaceholderText("Phone"), { target: { value: "9415550199" } });
  const sent = await runAnalysis();
  expect(sent.body).not.toHaveProperty("customer_id");
  expect(sent.body.contact).toEqual({ first_name: "Robin", last_name: "", email: "", phone: "9415550199" });
});

it("with nobody picked the create is what it was: the typed contact and no customer", async () => {
  route();
  await openDialogWithPhoto();
  const sent = await runAnalysis();
  expect(sent.body).not.toHaveProperty("customer_id");
  expect(sent.body.contact).toEqual({ first_name: "", last_name: "", email: "", phone: "" });
});

it("the saved sod date fills the box with its coverage and goes with the assessment", async () => {
  route(undefined, { sod_laid_on: "2026-12-01T00:00:00.000Z", sod_covers: "part", sod_area: "front yard" });
  await openDialogWithPhoto();
  await pickCustomer();
  await waitFor(() => expect(screen.getByLabelText("Sod laid on (optional)")).toHaveValue("2026-12-01"));
  expect(screen.getByText(/From this customer's record: part of the lawn \(front yard\)\./)).toBeInTheDocument();
  expect((await runAnalysis()).body.sod_laid_on).toBe("2026-12-01");
});

it("a cleared sod date is sent as none, and another customer starts over", async () => {
  route(undefined, { sod_laid_on: "2026-12-01", sod_covers: "whole" });
  await openDialogWithPhoto();
  await pickCustomer();
  await waitFor(() => expect(screen.getByLabelText("Sod laid on (optional)")).toHaveValue("2026-12-01"));
  fireEvent.click(screen.getByRole("button", { name: "Change" }));
  expect(screen.getByLabelText("Sod laid on (optional)")).toHaveValue("");
  await pickCustomer();
  await waitFor(() => expect(screen.getByLabelText("Sod laid on (optional)")).toHaveValue("2026-12-01"));
  fireEvent.change(screen.getByLabelText("Sod laid on (optional)"), { target: { value: "" } });
  expect((await runAnalysis()).body.sod_laid_on).toBe("");
});

it("a lawn made of photo cards asks what staff know and takes six photos; off, neither shows or is sent", async () => {
  route();
  photoCards = true;
  await openDialogWithPhoto();
  fireEvent.change(await screen.findByLabelText("Grass (optional)"), { target: { value: "st_augustine" } });
  expect(screen.getByText("Photos (1–6)")).toBeInTheDocument();
  expect((await runAnalysis()).body.lawn_facts).toEqual({ grass: "st_augustine" });
  // Leaving a picked customer starts the answers over.
  cleanup();
  route();
  await openDialogWithPhoto();
  await pickCustomer();
  fireEvent.change(await screen.findByLabelText("Grass (optional)"), { target: { value: "bahia" } });
  fireEvent.click(screen.getByRole("button", { name: "Change" }));
  expect(screen.getByLabelText("Grass (optional)")).toHaveValue("");
  cleanup();
  route();
  photoCards = false;
  await openDialogWithPhoto();
  expect(screen.queryByLabelText("Grass (optional)")).not.toBeInTheDocument();
  expect(screen.getByText("Photos (1–5)")).toBeInTheDocument();
  expect((await runAnalysis()).body).not.toHaveProperty("lawn_facts");
});

it("the note says it is used for a lawn, and a pest ID asks for no sod date", async () => {
  route();
  await openDialogWithPhoto();
  fireEvent.change(screen.getByLabelText("What should we know? (optional)"), { target: { value: "Fertilized last week." } });
  fireEvent.change(screen.getByLabelText("Sod laid on (optional)"), { target: { value: "2026-12-05" } });
  fireEvent.change(screen.getByRole("combobox", { name: "" }), { target: { value: "pest" } });
  expect(screen.queryByLabelText("Sod laid on (optional)")).not.toBeInTheDocument();
  expect(screen.getByLabelText("Notes (optional)")).toHaveValue("Fertilized last week.");
  const sent = await runAnalysis();
  expect(sent.body.note).toBe("Fertilized last week.");
  expect(sent.body).not.toHaveProperty("sod_laid_on");
});

it("a sound-alike customer is offered under Did you mean, never as an exact match", async () => {
  route(() => ok({ customers: [CUSTOMER, SOUND_ALIKE] }));
  await openDialogWithPhoto();
  fireEvent.change(customerSearch(), { target: { value: "Synth" } });
  await screen.findByRole("button", { name: /Synthetic Custimer/ });
  const text = document.body.textContent;
  expect(text.indexOf("Synthetic Customer")).toBeLessThan(text.indexOf("Did you mean"));
  expect(text.indexOf("Did you mean")).toBeLessThan(text.indexOf("Synthetic Custimer"));
});

it("a failed customer search says so instead of reading as no match", async () => {
  route(() => ({ ok: false, status: 500, json: async () => ({ error: "Internal error" }) }));
  await openDialogWithPhoto();
  fireEvent.change(customerSearch(), { target: { value: "Synth" } });
  expect(await screen.findByText(/Couldn.t search customers/)).toBeInTheDocument();
});
