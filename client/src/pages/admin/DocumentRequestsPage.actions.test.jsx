// @vitest-environment jsdom
// The row buttons and the countersign pop-up on Contracts > Requests: one action
// at a time, and a refused countersignature keeps what was typed.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DocumentRequestsPage from "./DocumentRequestsPage";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../lib/adminFetch", () => ({ adminFetch }));

const response = (data, { ok = true, status = 200 } = {}) => ({ ok, status, json: async () => data });
const request = (id, title, overrides = {}) => ({
  id,
  title,
  status: "sent",
  requestStatus: "sent",
  contractType: "document_template",
  documentTemplateKey: "service_agreement.termite_annual_protection",
  signedAt: null,
  countersignedAt: null,
  customerId: `customer-${id}`,
  customer: { name: `Customer ${id}` },
  deliverySummary: {},
  ...overrides,
});

let writes;
let answer;
beforeEach(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  adminFetch.mockReset();
  writes = [];
  answer = () => Promise.resolve(response({}));
  const rows = [
    request("first", "First open"),
    request("second", "Second open"),
    request("signed", "Signed annual", { status: "signed", requestStatus: "signed", signedAt: "2026-09-24T14:00:00.000Z" }),
  ];
  adminFetch.mockImplementation((path, options = {}) => {
    if (path === "/admin/contracts/requests/stats") return Promise.resolve(response({ stats: {} }));
    if (path.startsWith("/admin/contracts/requests?")) return Promise.resolve(response({ requests: rows }));
    if (options.method === "POST") {
      writes.push(path);
      return answer(path);
    }
    throw new Error(`Unexpected request: ${path}`);
  });
});

afterEach(cleanup);

const emailOn = (title) => within(screen.getByText(title).closest("tr")).getByRole("button", { name: "Email" });

it("lets no other row start a delivery while one is on its way, so the first row cannot be pressed twice", async () => {
  let land;
  answer = () => new Promise((resolve) => { land = () => resolve(response({})); });
  render(<MemoryRouter><DocumentRequestsPage /></MemoryRouter>);
  await screen.findByText("First open");

  fireEvent.click(emailOn("First open"));
  await waitFor(() => expect(writes).toEqual(["/admin/contracts/first/send-email"]));
  // Before: the second row stayed live, and pressing it brought the first row back to life mid-send.
  expect(emailOn("Second open")).toBeDisabled();
  fireEvent.click(emailOn("Second open"));
  expect(emailOn("First open")).toBeDisabled();
  expect(writes).toEqual(["/admin/contracts/first/send-email"]);

  land();
  await waitFor(() => expect(emailOn("First open")).toBeEnabled());
  expect(emailOn("Second open")).toBeEnabled();
  expect(writes).toEqual(["/admin/contracts/first/send-email"]);
});

it("keeps the countersign pop-up open with the typed name when the server refuses, and says why", async () => {
  answer = () => Promise.resolve(response({ error: "Only the certified operator on record can countersign." }, { ok: false, status: 403 }));
  render(<MemoryRouter><DocumentRequestsPage /></MemoryRouter>);
  await screen.findByText("Signed annual");
  fireEvent.click(within(screen.getByText("Signed annual").closest("tr")).getByRole("button", { name: /countersign/i }));

  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/type your full name/i), { target: { value: "Jordan Example" } });
  fireEvent.click(within(dialog).getByRole("button", { name: /^countersign$/i }));

  expect(await within(dialog).findByText("Only the certified operator on record can countersign.")).toBeInTheDocument();
  expect(within(dialog).getByLabelText(/type your full name/i)).toHaveValue("Jordan Example");
  expect(within(dialog).getByRole("button", { name: /^countersign$/i })).toBeEnabled();
  expect(writes).toEqual(["/admin/contracts/signed/countersign"]);
});

it("holds the countersign pop-up shut against Cancel and Escape while the countersignature is being recorded", async () => {
  let land;
  answer = () => new Promise((resolve) => { land = () => resolve(response({ updated: true })); });
  render(<MemoryRouter><DocumentRequestsPage /></MemoryRouter>);
  await screen.findByText("Signed annual");
  fireEvent.click(within(screen.getByText("Signed annual").closest("tr")).getByRole("button", { name: /countersign/i }));

  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/type your full name/i), { target: { value: "Jordan Example" } });
  fireEvent.click(within(dialog).getByRole("button", { name: /^countersign$/i }));

  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled());
  expect(within(dialog).getByRole("button", { name: /^countersign$/i })).toBeDisabled();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeInTheDocument();

  land();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByText("Countersigned")).toBeInTheDocument();
});
