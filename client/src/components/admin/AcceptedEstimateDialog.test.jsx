// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import AcceptedEstimateDialog from "./AcceptedEstimateDialog";

const { downloadPdfBlob } = vi.hoisted(() => ({ downloadPdfBlob: vi.fn() }));
vi.mock("../staffDocuments/common", () => ({ downloadPdfBlob }));

const ESTIMATE = { id: "estimate-1", customerId: "customer-1", customerName: "Ada Lovelace" };
const VIEW = {
  accepted: { at: "2026-12-01T15:00:00.000Z", via: "staff" },
  agreed: {
    lines: [{ label: "Pest Control", amount: 94, unit: "per_application", visitsPerYear: 4 }],
    monthlyAverage: 31.33, yearly: 376, setupFee: 99, discount: null,
  },
  billed: {
    lane: "per_application", monthly: null,
    visits: [{ id: "v1", date: "2026-12-29", serviceType: "Pest Control", kind: "invoice", amount: 104, agreedAmount: 94, differs: true }],
    invoices: [{ id: "i1", number: "INV-7", status: "sent", total: 104, due: 104, date: "2026-09-29", serviceType: "Pest Control" }],
  },
};
const reply = (body, ok = true, status = 200) => ({ ok, status, json: async () => body, blob: async () => new Blob(["%PDF"]) });
const show = (props) => render(<AcceptedEstimateDialog estimate={ESTIMATE} onClose={vi.fn()} onAudit={vi.fn()} onOpenCustomer={vi.fn()} {...props} />);

beforeEach(() => { downloadPdfBlob.mockReset(); vi.stubGlobal("fetch", vi.fn(async () => reply(VIEW))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("shows the agreed price, the bill, and the difference between them", async () => {
  show();
  expect(await screen.findByText("$94 per application, 4 a year")).toBeInTheDocument();
  expect(screen.getByText("$104")).toBeInTheDocument();
  expect(screen.getByText("They agreed to $94")).toHaveClass("text-alert-fg");
  expect(screen.getByText("Pest Control, Dec 29")).toBeInTheDocument();
  expect(screen.getByText("$104 due")).toBeInTheDocument();
  expect(screen.getByText(/^Marked won by staff, Dec 1, 2026/)).toBeInTheDocument();
});

it("raises no difference when the prices match or could not be compared", async () => {
  const visit = VIEW.billed.visits[0];
  fetch.mockResolvedValue(reply({
    ...VIEW,
    billed: { ...VIEW.billed, visits: [{ ...visit, amount: 94, differs: false }, { ...visit, id: "v2", kind: "unknown", amount: null, agreedAmount: null, differs: null }] },
  }));
  show();
  expect(await screen.findByText("Could not read this visit's bill")).toBeInTheDocument();
  expect(screen.queryByText(/^They agreed to \$/)).toBeNull();
});

it.each([
  ["an invoice", { kind: "invoice", amount: 94 }, "$94"],
  ["Auto Pay", { kind: "auto_charge", amount: 94 }, "$94, Auto Pay"],
  ["a visit the plan covers", { kind: "covered_membership", amount: null }, "In the monthly plan"],
  ["a visit with an invoice of its own", { kind: "invoiced", amount: null }, "Already invoiced"],
  ["a free visit", { kind: "no_charge", amount: 0 }, "No charge"],
])("says how %s bills", async (_name, bill, text) => {
  fetch.mockResolvedValue(reply({ ...VIEW, billed: { ...VIEW.billed, invoices: [], visits: [{ ...VIEW.billed.visits[0], differs: null, agreedAmount: null, ...bill }] } }));
  show();
  expect(await screen.findByText(text)).toBeInTheDocument();
});

it("leaves out the bill when no customer is linked, and the customer action with it", async () => {
  fetch.mockResolvedValue(reply({ ...VIEW, accepted: { at: VIEW.accepted.at, via: "customer" }, billed: null }));
  show({ estimate: { ...ESTIMATE, customerId: null } });
  expect(await screen.findByText(/^Accepted online, Dec 1, 2026/)).toBeInTheDocument();
  expect(screen.queryByText("Billed now")).toBeNull();
  expect(screen.queryByRole("button", { name: "Customer" })).toBeNull();
});

it("says why it could not load, and loads on Retry", async () => {
  fetch.mockResolvedValueOnce(reply({ error: "Database busy" }, false, 500));
  show();
  expect(await screen.findByRole("alert")).toHaveTextContent("Database busy");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("$94 per application, 4 a year")).toBeInTheDocument();
});

it("saves the PDF as a file, opens no window, and shows a failed one", async () => {
  const open = vi.spyOn(window, "open");
  show();
  await screen.findByText("$94 per application, 4 a year");
  fireEvent.click(screen.getByRole("button", { name: "PDF" }));
  await waitFor(() => expect(downloadPdfBlob).toHaveBeenCalledWith(expect.any(Blob), "Waves-Estimate-estimate.pdf"));
  expect(open).not.toHaveBeenCalled();
  fetch.mockResolvedValue(reply({}, false, 500));
  await waitFor(() => expect(screen.getByRole("button", { name: "PDF" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "PDF" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not open the PDF (500)");
});
