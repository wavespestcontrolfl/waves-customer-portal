// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcceptanceRecordDialog, MobileEstimateRow } from "./EstimatesPageV2";

const { openMessages } = vi.hoisted(() => ({ openMessages: vi.fn() }));
vi.mock("../../components/admin/customer360/CustomerSmsPanel", async (importOriginal) => ({
  ...await importOriginal(),
  useCustomerSms: () => openMessages,
  CustomerSmsProvider: ({ children }) => children,
}));

const ESTIMATE = {
  id: "estimate-1",
  token: "customer-link-token",
  status: "sent",
  // the server's verdict for an open sent row (GET /admin/estimates)
  staffPreviewable: true,
  customerId: "customer-1",
  customerName: "Ada Lovelace",
  customerPhone: "+19415550100",
  monthlyTotal: 189,
  createdAt: "2026-07-16T12:00:00.000Z",
  serviceLines: [],
};

function renderRow(props = {}) {
  return render(
    <MemoryRouter>
      <MobileEstimateRow estimate={ESTIMATE} {...props} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  openMessages.mockClear();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ customer: { id: "customer-1", first_name: "QA", last_name: "Current", phone: "+19415550199" } }) })));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("MobileEstimateRow source logo", () => {
  it.each([
    ["lead_webhook", "Website lead", "/waves-logo-ui.png"],
    ["quote_wizard", "Website quote", "/waves-logo-ui.png"],
    ["email_inquiry", "Email inquiry", "/integrations/gmail.svg"],
  ])("shows the logo for %s", (source, title, src) => {
    renderRow({ estimate: { ...ESTIMATE, source } });
    expect(screen.getByTitle(title).querySelector("img")).toHaveAttribute("src", src);
  });

  it("shows no source logo on a manual estimate", () => {
    const { container } = renderRow({ estimate: { ...ESTIMATE, source: "manual" } });
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("MobileEstimateRow accessibility", () => {
  it("keeps the customer summary separate from the row action controls", async () => {
    const onOpenCustomerPanel = vi.fn();
    const { container } = renderRow({ onOpenCustomerPanel });
    const row = container.querySelector('[data-estimate-id="estimate-1"]');
    const summary = screen.getByRole("button", {
      name: "Open Ada Lovelace customer estimate history",
    });

    expect(row).not.toHaveAttribute("role");
    expect(row).not.toHaveAttribute("tabindex");
    expect(summary.querySelector("button, a")).toBeNull();
    const call = screen.getByRole("button", { name: "Call via Waves" });
    expect(call).toHaveClass("ui-icon-action");
    const message = screen.getByRole("button", { name: "SMS" });
    expect(message).toHaveClass("ui-icon-action");
    fireEvent.click(message);
    await waitFor(() => expect(openMessages).toHaveBeenCalledWith({ id: "customer-1", firstName: "QA", lastName: "Current", phone: "+19415550199" }));
    expect(fetch).toHaveBeenCalledWith("/api/admin/customers/customer-1/estimates-summary", expect.any(Object));

    fireEvent.click(summary);
    expect(onOpenCustomerPanel).toHaveBeenCalledWith("customer-1");
  });

  it("renders the actions sheet above the persistent mobile navigation", () => {
    renderRow();

    fireEvent.click(screen.getByRole("button", { name: "Actions for Ada Lovelace" }));

    // The shared Dialog owns the layer as an inline value so callers cannot
    // accidentally let shell chrome (90–110) cover the action surface.
    expect(screen.getByRole("dialog")).toHaveStyle({ zIndex: "120" });
  });
  it("does not open the stale snapshot when live contact lookup fails", async () => {
    fetch.mockRejectedValue(new Error("Contact lookup unavailable"));
    renderRow();
    fireEvent.click(screen.getByRole("button", { name: "SMS" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmation" });
    expect(dialog).toHaveTextContent("Contact lookup unavailable");
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(openMessages).not.toHaveBeenCalled();
  });

});

describe("MobileEstimateRow per-application price and view actions", () => {
  const openActions = () =>
    fireEvent.click(screen.getByRole("button", { name: "Actions for Ada Lovelace" }));

  it("leads with the per-application price and keeps the monthly average secondary", () => {
    renderRow({
      estimate: { ...ESTIMATE, monthlyTotal: 31.33, perApplication: [{ label: "Pest Control", amount: 94, visitsPerYear: 4 }] },
    });
    expect(screen.getByText("$94 per application · 4 a year · $31/mo avg")).toBeInTheDocument();
  });

  it("lets a long per-application price shorten before the status label does", () => {
    const text = "$184 per application · 9 a year · $138/mo avg";
    renderRow({
      estimate: { ...ESTIMATE, status: "accepted", monthlyTotal: 138, perApplication: [{ label: "Lawn Care", amount: 184, visitsPerYear: 9 }] },
    });
    // jsdom has no layout, so this pins which item gives way on a narrow phone
    // row; scripts/qa/admin-pipeline-foundation.cjs checks the real layout.
    const price = screen.getByText(text);
    const status = screen.getByText("Accepted");
    expect(status.parentElement).toBe(price.parentElement);
    expect(price.parentElement).toHaveClass("flex", "overflow-hidden");
    expect(price).toHaveClass("min-w-0", "truncate");
    expect(price).toHaveAttribute("title", text);
    expect(status).toHaveClass("shrink-0");
    expect(status.nextElementSibling).toHaveClass("min-w-0", "flex-1", "truncate");
  });

  it("keeps cents on a non-whole per-application price", () => {
    renderRow({
      estimate: { ...ESTIMATE, monthlyTotal: 42.3, perApplication: [{ label: "Lawn Care", amount: 56.4, visitsPerYear: 9 }] },
    });
    expect(screen.getByText(/^\$56\.40 per application/)).toBeInTheDocument();
  });

  it("lists each service for a multi-service plan beside the plan figure", () => {
    renderRow({
      estimate: {
        ...ESTIMATE,
        monthlyTotal: 72.3,
        perApplication: [
          { label: "Lawn Care", amount: 56.4, visitsPerYear: 9 },
          { label: "Pest Control", amount: 90, visitsPerYear: 4 },
        ],
      },
    });
    expect(
      screen.getByText("$72/mo · Lawn Care $56.40 per application · Pest Control $90 per application"),
    ).toBeInTheDocument();
  });

  it("falls back to today's display with no per-application lines", () => {
    renderRow();
    expect(screen.getByText("$189/mo")).toBeInTheDocument();
    expect(screen.queryByText(/per application/)).toBeNull();
  });

  it("offers View estimate on an unaccepted row and opens the staff preview link", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    renderRow();
    openActions();
    fireEvent.click(screen.getByRole("button", { name: /View estimate/ }));
    expect(open).toHaveBeenCalledWith("/estimate/customer-link-token?adminPreview=1", "_blank", "noopener,noreferrer");
    expect(screen.queryByText("Preview customer view")).toBeNull();
  });

  it("opens the accepted document from the staff PDF route (works for archived rows too)", async () => {
    const win = { document: { write: vi.fn() }, close: vi.fn(), location: "" };
    const open = vi.spyOn(window, "open").mockImplementation(() => win);
    URL.createObjectURL = vi.fn(() => "blob:accepted");
    URL.revokeObjectURL = vi.fn();
    fetch.mockResolvedValue({ ok: true, blob: async () => new Blob(["%PDF"]) });
    const onViewAcceptance = vi.fn();
    const estimate = { ...ESTIMATE, status: "accepted", archivedAt: "2026-10-01T00:00:00Z", hasAcceptanceRecord: true };
    renderRow({ estimate, onViewAcceptance });
    openActions();
    expect(screen.queryByRole("button", { name: /^View estimate/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /View accepted estimate/ }));
    // the tab opens synchronously on the click, before the fetch resolves
    expect(open).toHaveBeenCalledWith("", "_blank");
    await waitFor(() => expect(win.location).toBe("blob:accepted"));
    expect(fetch).toHaveBeenCalledWith(
      "/api/admin/estimates/estimate-1/proposal.pdf",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: expect.stringMatching(/^Bearer /) }) }),
    );
    openActions();
    fireEvent.click(screen.getByRole("button", { name: /View acceptance record/ }));
    expect(onViewAcceptance).toHaveBeenCalledWith(estimate);
  });

  it.each([
    // the server's verdict: held for a re-price, invalidated, expired, send_failed or archived
    ["the staff preview cannot render it", { staffPreviewable: false }],
    ["it has no customer link", { token: null }],
  ])("uses the staff PDF (not the public preview) when %s", (_name, over) => {
    vi.spyOn(window, "open").mockImplementation(() => null);
    renderRow({ estimate: { ...ESTIMATE, ...over } });
    openActions();
    expect(screen.getByRole("button", { name: /View estimate \(PDF\)/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^View estimate$/ })).toBeNull();
  });

  it("shows an inline error, not an alert, when the PDF cannot be opened", async () => {
    const win = { document: { write: vi.fn() }, close: vi.fn(), location: "" };
    vi.spyOn(window, "open").mockImplementation(() => win);
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    fetch.mockResolvedValue({ ok: false, status: 500 });
    renderRow({ estimate: { ...ESTIMATE, status: "expired", staffPreviewable: false } });
    openActions();
    fireEvent.click(screen.getByRole("button", { name: /View estimate \(PDF\)/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not open the estimate PDF (500)");
    expect(win.close).toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it("hides the acceptance record action when none is recorded (Mark won)", () => {
    renderRow({ estimate: { ...ESTIMATE, status: "accepted", hasAcceptanceRecord: false }, onViewAcceptance: vi.fn() });
    openActions();
    expect(screen.getByRole("button", { name: /View accepted estimate/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /View acceptance record/ })).toBeNull();
  });
});

describe("AcceptanceRecordDialog", () => {
  it("shows the recorded time, terms version, terms text and device", async () => {
    fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        acceptance: {
          recordId: "ACC-ABCDEF12", termsVersion: "v1", termsText: "Sample terms text.",
          acceptedAt: "2026-10-02T15:00:00.000Z", ipMasked: "203.0.x.x", device: "iPhone · Safari",
        },
      }),
    });
    render(<AcceptanceRecordDialog estimate={{ id: "estimate-1" }} onClose={() => {}} />);
    expect(await screen.findByText("Sample terms text.")).toBeInTheDocument();
    expect(screen.getByText("v1")).toBeInTheDocument();
    expect(screen.getByText("iPhone · Safari")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith("/api/admin/estimates/estimate-1/acceptance", expect.any(Object));
  });

  it("says so when the record cannot be loaded", async () => {
    fetch.mockResolvedValue({ ok: false, status: 404, clone: () => ({ json: async () => ({ error: "No acceptance record for this estimate" }) }), json: async () => ({}) });
    render(<AcceptanceRecordDialog estimate={{ id: "estimate-1" }} onClose={() => {}} />);
    expect(await screen.findByText("No acceptance record for this estimate")).toBeInTheDocument();
  });
});

describe("MobileEstimateRow send and booking-link actions", () => {
  const openActions = () => fireEvent.click(screen.getByRole("button", { name: "Actions for Ada Lovelace" }));

  it("labels a failed send and offers Retry sending through the normal send dialog", () => {
    renderRow({ estimate: { ...ESTIMATE, status: "send_failed" } });
    expect(screen.getByText("Send failed")).toBeInTheDocument();
    openActions();
    expect(screen.getByRole("button", { name: "Retry sending estimate" })).toBeEnabled();
  });

  it("offers no staff accept on an open plan-start quote: only the customer accepts it (codex pre-push P1)", () => {
    renderRow({ estimate: { ...ESTIMATE, source: "plan_start" } });
    openActions();
    expect(screen.queryByRole("button", { name: "Mark won (verbal yes)" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mark annual prepay" })).not.toBeInTheDocument();
    cleanup();
    renderRow();
    openActions();
    expect(screen.getByRole("button", { name: "Mark won (verbal yes)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mark annual prepay" })).toBeInTheDocument();
  });

  it("offers no Edit estimate on a customer's own mint, which the server refuses to revise (codex pre-push P1)", () => {
    for (const source of ["plan_start", "plan_restart"]) {
      renderRow({ estimate: { ...ESTIMATE, source } });
      openActions();
      expect(screen.queryByRole("button", { name: "Edit estimate" })).not.toBeInTheDocument();
      cleanup();
    }
    renderRow();
    openActions();
    expect(screen.getByRole("button", { name: "Edit estimate" })).toBeInTheDocument();
  });

  it("offers Send booking link only on a row the server marks eligible", () => {
    renderRow({ estimate: { ...ESTIMATE, bookingLinkEligible: false } });
    openActions();
    expect(screen.queryByRole("button", { name: "Send booking link" })).not.toBeInTheDocument();
    cleanup();
    renderRow({ estimate: { ...ESTIMATE, bookingLinkEligible: true } });
    openActions();
    expect(screen.getByRole("button", { name: "Send booking link" })).toBeEnabled();
  });

  it("honors server extendEligible on an undelivered self-serve row whose sentAt was masked to null", () => {
    renderRow({ estimate: { ...ESTIMATE, status: "sent", sentAt: null, viewedAt: null, extendEligible: true } });
    openActions();
    expect(screen.getByRole("button", { name: "Extend estimate" })).toBeEnabled();
    cleanup();
    renderRow({ estimate: { ...ESTIMATE, status: "expired", sentAt: null, viewedAt: null, extendEligible: false } });
    openActions();
    expect(screen.queryByRole("button", { name: "Reopen + extend" })).not.toBeInTheDocument();
  });

  it("shows inline 1-tap Send and Delete buttons on non-archived draft rows only", () => {
    const onDeleteDraft = vi.fn();
    renderRow({ estimate: { ...ESTIMATE, status: "draft", archivedAt: null }, onDeleteDraft });
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    const deleteBtn = screen.getByRole("button", { name: "Delete" });
    expect(deleteBtn).not.toHaveClass("text-alert-fg");
    fireEvent.click(deleteBtn);
    expect(onDeleteDraft).toHaveBeenCalledWith(expect.objectContaining({ id: "estimate-1" }));

    cleanup();
    renderRow({ estimate: { ...ESTIMATE, status: "sent" }, onDeleteDraft });
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();

    cleanup();
    renderRow({ estimate: { ...ESTIMATE, status: "draft", archivedAt: "2026-11-01T00:00:00Z" }, onDeleteDraft });
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
  });
});
