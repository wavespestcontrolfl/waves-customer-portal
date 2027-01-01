// @vitest-environment jsdom
// Certified-operator countersignature on the termite annual protection
// agreement (owner ruling 2026-09-25, A-14): a RECORD step after the
// customer signs, offered only on signed annual agreements not yet
// countersigned, and the operator types their own name.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DocumentRequestsPage from "./DocumentRequestsPage";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../lib/adminFetch", () => ({ adminFetch }));

const ANNUAL_KEY = "service_agreement.termite_annual_protection";
const response = (data, { ok = true, status = 200 } = {}) => ({ ok, status, json: async () => data });
const request = (id, title, overrides = {}) => ({
  id,
  title,
  status: "signed",
  requestStatus: "signed",
  contractType: "document_template",
  documentTemplateKey: ANNUAL_KEY,
  signedAt: "2026-09-24T14:00:00.000Z",
  countersignedAt: null,
  customerId: `customer-${id}`,
  customer: { name: `Customer ${id}` },
  deliverySummary: {},
  ...overrides,
});

let listPaths;
let rows;
beforeEach(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  adminFetch.mockReset();
  listPaths = [];
  rows = [
    request("annual", "Annual agreement"),
    request("done", "Countersigned annual", { countersignedAt: "2026-09-25T14:00:00.000Z" }),
    request("quarterly", "Quarterly agreement", { documentTemplateKey: "service_agreement.termite_bait_program_purchase" }),
    request("unsigned", "Unsigned annual", { status: "viewed", requestStatus: "viewed", signedAt: null }),
    request("cancelledAfter", "Cancelled after signing", { status: "cancelled", requestStatus: "cancelled" }),
    request("cancelledBefore", "Cancelled before signing", { status: "cancelled", requestStatus: "cancelled", signedAt: null }),
  ];
  adminFetch.mockImplementation((path, options = {}) => {
    if (path === "/admin/contracts/requests/stats") return Promise.resolve(response({ stats: {} }));
    if (path.startsWith("/admin/contracts/requests?")) {
      listPaths.push(path);
      return Promise.resolve(response({ requests: rows }));
    }
    if (path === "/admin/contracts/annual/countersign" && options.method === "POST") {
      rows = rows.map((row) => (row.id === "annual" ? { ...row, countersignedAt: "2026-09-25T15:00:00.000Z" } : row));
      return Promise.resolve(response({ updated: true }));
    }
    if (path === "/admin/contracts/done/pdf") {
      return Promise.resolve({ ok: true, status: 200, blob: async () => new Blob(["%PDF"], { type: "application/pdf" }) });
    }
    throw new Error(`Unexpected request: ${path}`);
  });
});

afterEach(cleanup);

function rowFor(title) {
  return screen.getByText(title).closest("tr");
}

it("preselects the Signed tab from ?status=signed (the countersign bell's link)", async () => {
  render(<MemoryRouter initialEntries={["/admin/contracts?tab=requests&status=signed"]}><DocumentRequestsPage /></MemoryRouter>);
  await screen.findByText("Annual agreement");
  expect(listPaths[0]).toContain("status=signed");
});

it("follows ?status= when the bell link navigates to the already-mounted page (codex #4842 r1 P2)", async () => {
  function GoToSigned() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate("/admin/contracts?tab=requests&status=signed")}>open bell link</button>;
  }
  render(
    <MemoryRouter initialEntries={["/admin/contracts?tab=requests&status=open"]}>
      <GoToSigned />
      <DocumentRequestsPage />
    </MemoryRouter>,
  );
  await screen.findByText("Annual agreement");
  expect(listPaths.at(-1)).toContain("status=open");
  fireEvent.click(screen.getByRole("button", { name: "open bell link" }));
  await waitFor(() => expect(listPaths.at(-1)).toContain("status=signed"));
});

it("picking a status clears the stale ?status= so the SAME bell link works again (codex #4842 r2 P2)", async () => {
  function GoToSigned() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate("/admin/contracts?tab=requests&status=signed")}>open bell link</button>;
  }
  render(
    <MemoryRouter initialEntries={["/admin/contracts?tab=requests&status=signed"]}>
      <GoToSigned />
      <DocumentRequestsPage />
    </MemoryRouter>,
  );
  await screen.findByText("Annual agreement");
  expect(listPaths.at(-1)).toContain("status=signed");
  fireEvent.click(screen.getByRole("button", { name: /^Filters/ }));
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "open" } });
  await waitFor(() => expect(listPaths.at(-1)).toContain("status=open"));
  fireEvent.click(screen.getByRole("button", { name: "open bell link" }));
  await waitFor(() => expect(listPaths.at(-1)).toContain("status=signed"));
});

it("offers Countersign only on a signed, not-yet-countersigned annual agreement", async () => {
  render(<MemoryRouter><DocumentRequestsPage /></MemoryRouter>);
  await screen.findByText("Annual agreement");
  expect(within(rowFor("Annual agreement")).getByRole("button", { name: /countersign/i })).toBeInTheDocument();
  expect(within(rowFor("Countersigned annual")).queryByRole("button", { name: /countersign/i })).toBeNull();
  expect(within(rowFor("Countersigned annual")).getByText("Countersigned")).toBeInTheDocument();
  expect(within(rowFor("Quarterly agreement")).queryByRole("button", { name: /countersign/i })).toBeNull();
  expect(within(rowFor("Unsigned annual")).queryByRole("button", { name: /countersign/i })).toBeNull();
  // Cancelling after the customer signed keeps the record step (codex #4842 r4 P1).
  expect(within(rowFor("Cancelled after signing")).getByRole("button", { name: /countersign/i })).toBeInTheDocument();
  expect(within(rowFor("Cancelled before signing")).queryByRole("button", { name: /countersign/i })).toBeNull();
});

it("Back from a bell link (?status=signed → no status) returns to Open (codex #4842 r4 P2)", async () => {
  function Nav() {
    const navigate = useNavigate();
    return (
      <>
        <button type="button" onClick={() => navigate("/admin/contracts?tab=requests&status=signed")}>open bell link</button>
        <button type="button" onClick={() => navigate(-1)}>go back</button>
      </>
    );
  }
  render(
    <MemoryRouter initialEntries={["/admin/contracts?tab=requests"]}>
      <Nav />
      <DocumentRequestsPage />
    </MemoryRouter>,
  );
  await screen.findByText("Annual agreement");
  expect(listPaths.at(-1)).toContain("status=open");
  fireEvent.click(screen.getByRole("button", { name: "open bell link" }));
  await waitFor(() => expect(listPaths.at(-1)).toContain("status=signed"));
  fireEvent.click(screen.getByRole("button", { name: "go back" }));
  await waitFor(() => expect(listPaths.at(-1)).toContain("status=open"));
});

it("requires a typed name, posts it, and refreshes the row as countersigned", async () => {
  render(<MemoryRouter><DocumentRequestsPage /></MemoryRouter>);
  await screen.findByText("Annual agreement");
  fireEvent.click(within(rowFor("Annual agreement")).getByRole("button", { name: /countersign/i }));

  const dialog = await screen.findByRole("dialog");
  const cancel = within(dialog).getByRole("button", { name: "Cancel" });
  expect(cancel).not.toHaveClass("ui-btn-primary");
  expect(cancel).not.toHaveClass("ui-btn-secondary");
  const confirm = within(dialog).getByRole("button", { name: /^countersign$/i });
  expect(confirm).toHaveClass("ui-btn-primary");
  expect(confirm).toBeDisabled();
  fireEvent.change(within(dialog).getByLabelText(/type your full name/i), { target: { value: "  Adam Owner " } });
  expect(confirm).toBeEnabled();
  fireEvent.click(confirm);

  await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(
    "/admin/contracts/annual/countersign",
    expect.objectContaining({ method: "POST", body: { name: "Adam Owner" } }),
  ));
  await waitFor(() => expect(within(rowFor("Annual agreement")).queryByRole("button", { name: /countersign/i })).toBeNull());
  expect(within(rowFor("Annual agreement")).getByText("Countersigned")).toBeInTheDocument();
});

it("a signed row offers the executed PDF (countersigned or not), fetched with admin auth (codex #4842 r1 P2)", async () => {
  const tab = { location: { href: "" }, close: vi.fn() };
  const openSpy = vi.spyOn(window, "open").mockReturnValue(tab);
  URL.createObjectURL = vi.fn(() => "blob:signed-pdf");
  URL.revokeObjectURL = vi.fn();
  try {
    render(<MemoryRouter><DocumentRequestsPage /></MemoryRouter>);
    await screen.findByText("Annual agreement");
    // Signed but not yet countersigned: the executed copy is offered too.
    const signedPdfBtn = within(rowFor("Annual agreement")).getByRole("button", { name: /signed pdf/i });
    expect(signedPdfBtn).toBeInTheDocument();
    // Countersign is the next step on this row, so it is the yellow one.
    expect(signedPdfBtn).not.toHaveClass("ui-btn-primary");
    expect(within(rowFor("Annual agreement")).getByRole("button", { name: "Countersign" })).toHaveClass("ui-btn-primary");
    expect(within(rowFor("Countersigned annual")).getByRole("button", { name: "Signed PDF" })).toHaveClass("ui-btn-primary");
    fireEvent.click(within(rowFor("Countersigned annual")).getByRole("button", { name: /signed pdf/i }));
    await waitFor(() => expect(tab.location.href).toBe("blob:signed-pdf"));
    expect(adminFetch).toHaveBeenCalledWith("/admin/contracts/done/pdf");
  } finally {
    openSpy.mockRestore();
  }
});
