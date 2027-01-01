// @vitest-environment jsdom
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import CustomerDocumentsSection from "./CustomerDocumentsSection";
import { etDateString } from "../../lib/timezone";

const mockAdminFetch = vi.fn();
vi.mock("../../lib/adminFetch", () => ({
  adminFetch: (...args) => mockAdminFetch(...args),
}));

const okJson = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const CUSTOMER_A = {
  id: "22222222-2222-4222-8222-222222222222",
  firstName: "Alex",
  lastName: "Morgan",
  email: "alex@example.com",
};

const CUSTOMER_B = {
  id: "44444444-4444-4444-8444-444444444444",
  firstName: "Jordan",
  lastName: "Taylor",
  email: "",
};

const SAMPLE_DOC = {
  id: "33333333-3333-4333-8333-333333333333",
  customerId: CUSTOMER_A.id,
  documentType: "service_agreement",
  documentTypeLabel: "Agreement / Termite Bond",
  title: "WaveGuard Termite Bond",
  description: "Signed annual termite agreement",
  fileName: "WaveGuard_Termite_Bond.pdf",
  fileSizeBytes: 83294,
  createdAt: "2025-05-12T12:00:00.000Z",
  hasFile: true,
  emailSendState: null,
  emailedAt: null,
  emailedTo: null,
  canEmail: true,
  canDelete: true,
};

describe("CustomerDocumentsSection", () => {
  let openSpy;

  beforeEach(() => {
    vi.clearAllMocks();
    openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  });

  afterEach(() => {
    cleanup();
    openSpy.mockRestore();
  });

  test("a technician opens and emails a file and reads the agreements, with no Upload or Remove", async () => {
    mockAdminFetch.mockResolvedValueOnce({ ok: true, json: async () => ({
      emailEnabled: true,
      documents: [{ id: "f1", title: "Termite bond", fileName: "bond.pdf", hasFile: true, canEmail: true }],
      agreements: [{ id: "a1", title: "Service agreement", status: "viewed", contractType: "document_template", createdAt: "2026-12-01T15:00:00Z", sharedAt: "2026-12-02T15:00:00Z" }],
    }) });
    render(<CustomerDocumentsSection customer={CUSTOMER_A} />);
    expect(await screen.findByText("Service agreement")).toBeInTheDocument();
    expect(screen.getByText("Viewed")).toBeInTheDocument();
    expect(screen.getByText("Sent · Dec 2, 2026")).toBeInTheDocument();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["View", "Email"]);
  });

  test("says the office keeps the documents when the customer has another home", async () => {
    mockAdminFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ documents: [], agreements: [], withOffice: true }) });
    render(<CustomerDocumentsSection customer={CUSTOMER_A} />);
    expect(await screen.findByText(/The office keeps this customer/)).toBeInTheDocument();
  });

  test("loads documents, hides Email button when dark gate is off, and opens tab synchronously before awaiting signed URL", async () => {
    const fakeTab = { opener: window, location: { assign: vi.fn() }, close: vi.fn() };
    openSpy.mockReturnValue(fakeTab);
    let resolveDownload;
    mockAdminFetch
      .mockResolvedValueOnce(okJson({ documents: [SAMPLE_DOC], emailEnabled: false }))
      .mockImplementationOnce(() => new Promise((r) => { resolveDownload = r; }))
      .mockResolvedValueOnce(okJson({ error: "Link expired" }, 500));

    render(<CustomerDocumentsSection customer={CUSTOMER_A} isAdmin />);

    expect(await screen.findByText("WaveGuard Termite Bond")).toBeInTheDocument();
    expect(screen.getByText("Agreement / Termite Bond")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Email$/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Remove/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /View/i }));
    // Blank tab opens synchronously during click before fetch settles, with opener detached.
    expect(openSpy).toHaveBeenCalledWith("", "_blank");
    expect(fakeTab.opener).toBeNull();
    resolveDownload(okJson({ url: "https://s3.example/signed-bond.pdf", expiresInSeconds: 300 }));
    await waitFor(() => {
      expect(fakeTab.location.assign).toHaveBeenCalledWith("https://s3.example/signed-bond.pdf");
    });

    // Failed download URL fetch closes the pre-opened blank tab cleanly.
    fireEvent.click(screen.getByRole("button", { name: /View/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Link expired");
    expect(fakeTab.close).toHaveBeenCalledTimes(1);
  });

  test("uploads silently via FormData, excludes WDO category, and blocks >7 MB files client-side", async () => {
    mockAdminFetch
      .mockResolvedValueOnce(okJson({ documents: [], emailEnabled: false }))
      .mockResolvedValueOnce(okJson({ document: SAMPLE_DOC }, 201))
      .mockResolvedValueOnce(okJson({ documents: [SAMPLE_DOC], emailEnabled: false }));

    render(<CustomerDocumentsSection customer={CUSTOMER_A} isAdmin />);
    await waitFor(() => expect(screen.queryByText(/Loading uploaded documents/)).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /^Upload$/i }));
    const categorySelect = screen.getByLabelText("Category");
    const optionValues = Array.from(categorySelect.querySelectorAll("option")).map((o) => o.value);
    expect(optionValues).not.toContain("wdo_inspection");
    expect(optionValues).not.toContain("service_report");
    expect(optionValues).not.toContain("invoice");

    const fileInput = screen.getByLabelText("Document file");
    const oversized = new File([new Uint8Array(7 * 1024 * 1024 + 1)], "huge.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [oversized] } });
    expect(await screen.findByRole("alert")).toHaveTextContent("7 MB or smaller");

    const validPdf = new File(["%PDF-1.4\n"], "WaveGuard_Termite_Bond.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [validPdf] } });
    expect(screen.getByLabelText("Title")).toHaveValue("WaveGuard Termite Bond");

    expect(screen.getByLabelText("Document date")).toHaveValue(etDateString());
    fireEvent.change(screen.getByLabelText("Document date"), { target: { value: "2025-05-12" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Signed bond copy" } });
    fireEvent.click(screen.getByRole("button", { name: /Upload silently/i }));

    await waitFor(() => {
      expect(mockAdminFetch).toHaveBeenCalledWith(
        `/admin/customers/${CUSTOMER_A.id}/documents`,
        expect.objectContaining({ method: "POST", body: expect.any(FormData) }),
      );
    });
    const sentForm = mockAdminFetch.mock.calls[1][1].body;
    expect(sentForm.get("documentType")).toBe("service_agreement");
    expect(sentForm.get("title")).toBe("WaveGuard Termite Bond");
    expect(sentForm.get("documentDate")).toBe("2025-05-12");
    expect(sentForm.get("description")).toBe("Signed bond copy");
    expect(await screen.findByText(/Uploaded "WaveGuard Termite Bond" silently/i)).toBeInTheDocument();
  });

  test("shows Email button when gate is ON, confirms exact recipient, sends expectedEmail, and updates row", async () => {
    const emailedDoc = {
      ...SAMPLE_DOC,
      emailSendState: "sent",
      emailedAt: "2026-12-15T12:00:00.000Z",
      emailedTo: "alex@example.com",
      canEmail: false,
      canDelete: false,
    };
    mockAdminFetch
      .mockResolvedValueOnce(okJson({ documents: [SAMPLE_DOC], emailEnabled: true }))
      .mockResolvedValueOnce(okJson({ ok: true, document: emailedDoc }))
      .mockResolvedValueOnce(okJson({ documents: [emailedDoc], emailEnabled: true }));

    render(<CustomerDocumentsSection customer={CUSTOMER_A} isAdmin />);
    const emailBtn = await screen.findByRole("button", { name: /^Email$/i });
    fireEvent.click(emailBtn);

    expect(screen.getByText(/Email document to customer\?/i)).toBeInTheDocument();
    expect(screen.getByText(/Alex Morgan \(alex@example\.com\)/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Send$/i }));
    await waitFor(() => {
      expect(mockAdminFetch).toHaveBeenCalledWith(
        `/admin/customers/${CUSTOMER_A.id}/documents/${SAMPLE_DOC.id}/email`,
        { method: "POST", body: { expectedEmail: "alex@example.com" } },
      );
    });

    expect(await screen.findByText(/Emailed "WaveGuard Termite Bond" to alex@example\.com/i)).toBeInTheDocument();
    expect(screen.getByText("Emailed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Email$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Remove/i })).not.toBeInTheDocument();
  });

  test("removes un-emailed document behind explicit modal confirmation and displays deletion errors inside modal", async () => {
    mockAdminFetch
      .mockResolvedValueOnce(okJson({ documents: [SAMPLE_DOC], emailEnabled: false }))
      .mockResolvedValueOnce(okJson({ error: "Documents that have been emailed cannot be deleted." }, 409))
      .mockResolvedValueOnce(okJson({ ok: true, deletedId: SAMPLE_DOC.id }))
      .mockResolvedValueOnce(okJson({ documents: [], emailEnabled: false }));

    render(<CustomerDocumentsSection customer={CUSTOMER_A} isAdmin />);
    fireEvent.click(await screen.findByRole("button", { name: /Remove/i }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(/Remove document\?/i);

    fireEvent.click(within(dialog).getByRole("button", { name: /^Remove$/i }));
    await waitFor(() => {
      expect(dialog).toHaveTextContent("Documents that have been emailed cannot be deleted.");
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /^Remove$/i }));
    await waitFor(() => {
      expect(mockAdminFetch).toHaveBeenCalledWith(
        `/admin/customers/${CUSTOMER_A.id}/documents/${SAMPLE_DOC.id}`,
        { method: "DELETE" },
      );
    });
    expect(await screen.findByText(/Removed "WaveGuard Termite Bond"/i)).toBeInTheDocument();
  });

  test("handles missing email, uncertain state, load error retry, and customer-switch stale response cancellation", async () => {
    let resolveFirst;
    mockAdminFetch
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce(okJson({ error: "Server busy" }, 503))
      .mockResolvedValueOnce(okJson({
        documents: [{
          ...SAMPLE_DOC,
          id: "55555555-5555-4555-8555-555555555555",
          title: "VeryLongUnbrokenDocumentTitleForMobileOverflowTesting20261215",
          fileName: "extremely_long_unbroken_filename_without_spaces_for_overflow_check.pdf",
          emailSendState: "uncertain",
          canEmail: true,
          canDelete: false,
        }],
        emailEnabled: true,
      }));

    const { rerender } = render(<CustomerDocumentsSection customer={CUSTOMER_A} isAdmin />);
    rerender(<CustomerDocumentsSection customer={CUSTOMER_B} isAdmin />);

    // Stale response for CUSTOMER_A resolves after switching to CUSTOMER_B — must be ignored.
    resolveFirst(okJson({ documents: [SAMPLE_DOC], emailEnabled: true }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Server busy");
    expect(screen.queryByText("WaveGuard Termite Bond")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));
    expect(await screen.findByText("Email unconfirmed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Email$/i })).toBeDisabled();
  });
});
