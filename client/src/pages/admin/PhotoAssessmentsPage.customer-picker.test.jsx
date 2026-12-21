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

const CUSTOMER = {
  id: "cccccccc-0000-4000-8000-000000000003", firstName: "Synthetic", lastName: "Customer",
  phone: "+19415550142", email: "synthetic@example.invalid", address: "100 Example Court, Venice, FL 34285", city: "Venice",
};
const SOUND_ALIKE = { ...CUSTOMER, id: "dddddddd-0000-4000-8000-000000000004", lastName: "Custimer", approximate: true };
const ok = (body, status = 200) => ({ ok: true, status, json: async () => body });

// Every create the dialog sends, and every other read the page makes.
let created;
function route(customers = () => ok({ customers: [CUSTOMER] })) {
  created = [];
  adminFetch.mockImplementation(async (path, options = {}) => {
    if (path.startsWith("/admin/customers?")) return customers(path);
    if (options.method === "POST") {
      created.push({ path, body: options.body });
      return ok({ success: true, id: "aaaaaaaa-0000-4000-8000-000000000001", type: "lawn" }, 201);
    }
    if (path.startsWith("/admin/photo-assessments?")) return ok({ assessments: [], gates: { lawn: false, pest: false } });
    return ok({});
  });
}

beforeEach(() => {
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
  expect(adminFetch).toHaveBeenCalledWith("/admin/customers?search=Synth&limit=8&suggest=1");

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
