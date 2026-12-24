// @vitest-environment jsdom
// WDO report hold (GATE_WDO_REPORT_HOLD, owner 2026-11-24): "Invoice now, report after payment"
// sits beside "Send report + invoice" only while the server offers it, sends the hold flag on
// the preview and the send, and a held project shows its banner (with the failure reason when
// the paid release did not send).
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectDetail } from "./ProjectsPage";

vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: () => {} }));
vi.mock("../../hooks/useIsMobile", () => ({ default: () => false }));
vi.mock("../../components/tech/WdoIntelligenceBar", () => ({ default: () => null }));
vi.mock("../../components/tech/WdoSignaturePad", () => ({ default: () => null }));
vi.mock("../../components/tech/ProjectFindingFieldInput", () => ({
  default: () => null,
  ProjectFindingRow: () => null,
  editedFindings: (_fields, f, key, val) => ({ ...f, [key]: val }),
  hasCatalogBackedProjectFields: () => false,
  normalizeApplicationRows: (v) => (Array.isArray(v) ? v : []),
}));
vi.mock("../ProjectReportViewPage", () => ({ parseSections: () => null, TERMITE_COMPLIANCE_SECTIONS: {} }));
vi.mock("../../components/admin/customer360/CustomerSmsPanel", () => ({
  useCustomerSms: () => () => {},
  CustomerSmsProvider: ({ children }) => children,
  openEstimateMessages: () => {},
}));

const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data, blob: async () => new Blob(["pdf"]) });
const typesRegistry = { wdo_inspection: { label: "WDO inspection", findingsFields: [] } };
const baseProject = {
  id: "project-1",
  project_type: "wdo_inspection",
  customer_id: "customer-1",
  customer_name: "Synthetic customer",
  title: "Synthetic WDO",
  status: "draft",
  findings: { property_address: "1 Synthetic Way", wdo_finding: "No visible evidence", inspection_scope: "Interior and exterior" },
  recommendations: "",
  project_date: "2026-11-05",
  wdo_signature: { signed: true, content_stale: false },
};

// newInvoice: the preview finds no invoice yet (a brand-new WDO) until a prepare call creates the draft.
// emailOutcome: what the send reports for the email leg.
function stubProject(project, { newInvoice = false, emailOutcome = { ok: true }, canAdminActions = true } = {}) {
  let prepared = !newInvoice;
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    const path = String(url).replace(/^\/api/, "");
    if (path === "/admin/projects/project-1") return response({ project, photos: [], closeoutPreview: { canClose: true, billing: { required: false }, followup: { required: false } } });
    if (path.endsWith("/activity")) return response({ activity: [] });
    if (path.endsWith("/send-with-invoice")) {
      const body = JSON.parse(opts.body);
      if (body.prepare_invoice) { prepared = true; return response({ prepared: true, invoice: { id: "inv-1", invoice_number: "WPC-1", total: 175, billing_fingerprint: "0123456789abcdef" } }); }
      return body.dry_run
        ? response({ dry_run: true, invoice: { id: prepared ? "inv-1" : null, invoice_number: "WPC-1", total: 175, created: false, billing_fingerprint: "0123456789abcdef" }, email_routing: { recipient: "synthetic@example.invalid" }, report_hold_release: { recipient: "synthetic@example.invalid", copies: ["closing@example.invalid"] } })
        : response({ sent: true, report_held: !!body.hold_report_until_paid, invoice: { invoice_number: "WPC-1" }, channels: { email: emailOutcome } });
    }
    throw new Error("Unexpected synthetic project request: " + path);
  }));
  render(
    <MemoryRouter>
      <ProjectDetail projectId="project-1" typesRegistry={typesRegistry} onClose={() => {}} canAdminActions={canAdminActions} />
    </MemoryRouter>,
  );
}
const invoiceCalls = () => fetch.mock.calls
  .filter(([url, opts]) => String(url).endsWith("/send-with-invoice") && opts?.method === "POST")
  .map(([, opts]) => JSON.parse(opts.body));

beforeEach(() => {
  vi.stubGlobal("React", React);
  localStorage.setItem("waves_admin_token", "synthetic-token");
  localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("WDO report hold on the project page", () => {
  it("a held send of a brand-new WDO prepares the invoice first, confirms THAT invoice, and sends its id and fingerprint", async () => {
    stubProject({ ...baseProject, report_payment_hold_available: true }, { newInvoice: true });
    fireEvent.click(await screen.findByRole("button", { name: "Invoice now, report after payment" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    await waitFor(() => expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/send-with-invoice")).length).toBe(4));
    const bodies = fetch.mock.calls.filter(([url]) => String(url).endsWith("/send-with-invoice")).map(([, opts]) => JSON.parse(opts.body));
    expect(bodies.map((b) => (b.prepare_invoice ? "prepare" : b.dry_run ? "dry_run" : "send"))).toEqual(["dry_run", "prepare", "dry_run", "send"]);
    // the hold intent rides on the preparation, so the server checks the hold before it makes the draft
    expect(bodies[1]).toEqual(expect.objectContaining({ prepare_invoice: true, hold_report_until_paid: true }));
    expect(bodies[3]).toEqual(expect.objectContaining({ invoice_id: "inv-1", hold_report_until_paid: true, expected_billing_fingerprint: "0123456789abcdef" }));
  });

  it("an invoice email of unknown outcome says to check before resending, and that the report stays held", async () => {
    stubProject({ ...baseProject, report_payment_hold_available: true }, { emailOutcome: { ok: false, uncertain: true, error: "timeout" } });
    fireEvent.click(await screen.findByRole("button", { name: "Invoice now, report after payment" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    expect(await screen.findByText(/invoice email outcome is unknown\. Check that the customer got it before resending\. The report stays held/)).toBeInTheDocument();
  });

  it("a plain send whose email outcome is unknown never says the report is held", async () => {
    stubProject({ ...baseProject, report_payment_hold_available: true }, { emailOutcome: { ok: false, uncertain: true, error: "timeout" } });
    fireEvent.click(await screen.findByRole("button", { name: "Send report + invoice" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    expect(await screen.findByText(/Report \+ invoice WPC-1 delivered/)).toBeInTheDocument();
    expect(screen.queryByText(/report stays held/)).not.toBeInTheDocument();
  });

  it("a held report on a closed project still offers Send report now, and no other send button", async () => {
    stubProject({ ...baseProject, status: "closed", report_hold_status: "held" });
    expect(await screen.findByRole("button", { name: "Send report now" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send report + invoice" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send report" })).not.toBeInTheDocument();
  });

  it("a technician cannot send a held report, and is told the office can", async () => {
    stubProject({ ...baseProject, report_hold_status: "held" }, { canAdminActions: false });
    expect(await screen.findByText(/The office can send it sooner\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Send/ })).not.toBeInTheDocument();
  });

  it("an open project with a held report offers Send report, and no plain Send report + invoice", async () => {
    stubProject({ ...baseProject, report_hold_status: "held" });
    expect(await screen.findByRole("button", { name: "Send report" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send report + invoice" })).not.toBeInTheDocument();
  });

  it("a closed project that is not held offers no send button", async () => {
    stubProject({ ...baseProject, status: "closed", report_hold_status: null });
    await screen.findByRole("button", { name: "Save changes" });
    expect(screen.queryByRole("button", { name: "Send report now" })).not.toBeInTheDocument();
  });

  it("offers no hold button unless the server offers the hold", async () => {
    stubProject(baseProject);
    await screen.findByRole("button", { name: "Send report + invoice" });
    expect(screen.queryByRole("button", { name: "Invoice now, report after payment" })).not.toBeInTheDocument();
  });

  it("sends the hold flag on the preview and the send, and says the report is held", async () => {
    stubProject({ ...baseProject, report_payment_hold_available: true });
    fireEvent.click(await screen.findByRole("button", { name: "Invoice now, report after payment" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmation" });
    expect(dialog).toHaveTextContent("hold the WDO report until it is paid");
    expect(dialog).toHaveTextContent("report waits until it does");
    // the addresses payment will email, from the dry run (the release's own recipient rule)
    expect(dialog).toHaveTextContent("After payment the report goes to: synthetic@example.invalid, closing@example.invalid");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(invoiceCalls()).toHaveLength(2));
    const [preview, send] = invoiceCalls();
    expect(preview).toEqual(expect.objectContaining({ dry_run: true, hold_report_until_paid: true }));
    // the send hands back the fingerprint of the amount the operator confirmed
    expect(send).toEqual(expect.objectContaining({ invoice_id: "inv-1", hold_report_until_paid: true, expected_billing_fingerprint: "0123456789abcdef" }));
    expect(await screen.findByText(/The report is held and goes out by itself once the invoice is paid/)).toBeInTheDocument();
  });

  it("the normal Send report + invoice sends no hold flag", async () => {
    stubProject({ ...baseProject, report_payment_hold_available: true });
    fireEvent.click(await screen.findByRole("button", { name: "Send report + invoice" }));
    await screen.findByRole("dialog", { name: "Confirmation" });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(invoiceCalls()).toHaveLength(2));
    expect(invoiceCalls().every((body) => !("hold_report_until_paid" in body))).toBe(true);
  });

  it("a held project shows the banner", async () => {
    stubProject({ ...baseProject, report_hold_status: "held" });
    expect(await screen.findByText(/Report held until the invoice is paid/)).toBeInTheDocument();
  });

  it.each(["paid", "prepaid"])("a held project whose %s release failed shows the reason", async (invoiceStatus) => {
    stubProject({ ...baseProject, report_hold_status: "held", report_hold_invoice_status: invoiceStatus, report_hold_last_error: "Licensee signature required, re-sign to release the paid report" });
    expect(await screen.findByText(/The invoice is paid, but the report did not send: Licensee signature required/)).toBeInTheDocument();
  });

  it.each(["processing", "partial", "sent", null])("says the invoice is paid only for a paid invoice (status %s is not)", async (invoiceStatus) => {
    stubProject({ ...baseProject, report_hold_status: "held", report_hold_invoice_status: invoiceStatus, report_hold_last_error: "No email on file" });
    expect(await screen.findByText(/The report did not send: No email on file/)).toBeInTheDocument();
    expect(screen.queryByText(/The invoice is paid/)).not.toBeInTheDocument();
  });

  it("a released or never-held project shows no banner", async () => {
    stubProject({ ...baseProject, report_hold_status: "released" });
    await screen.findByRole("button", { name: "Send report + invoice" });
    expect(screen.queryByText(/Report held until the invoice is paid/)).not.toBeInTheDocument();
  });

  it("auto-closes the project and open linked visit after a clean held send", async () => {
    let closedCalled = 0;
    let projectStatus = "draft";
    vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1") {
        return response({
          project: { ...baseProject, status: projectStatus, report_payment_hold_available: true },
          photos: [],
          closeoutPreview: {
            canClose: true,
            billing: { required: false },
            followup: { required: false },
            serviceCompletion: { willCompleteService: true },
          },
        });
      }
      if (path.endsWith("/activity")) return response({ activity: [] });
      if (path.endsWith("/send-with-invoice")) {
        const body = JSON.parse(opts.body);
        return body.dry_run
          ? response({ dry_run: true, invoice: { id: "inv-1", invoice_number: "WPC-1", total: 175, created: false, billing_fingerprint: "fp-1" }, email_routing: { recipient: "synthetic@example.invalid" }, report_hold_release: { recipient: "synthetic@example.invalid", copies: [] } })
          : response({ sent: true, report_held: true, invoice: { invoice_number: "WPC-1" }, channels: { email: { ok: true } } });
      }
      if (path === "/admin/projects/project-1/close" && opts.method === "POST") {
        closedCalled += 1;
        projectStatus = "closed";
        return response({ project: { ...baseProject, status: "closed", report_hold_status: "held" }, serviceCompleted: true });
      }
      throw new Error("Unexpected synthetic project request: " + path);
    }));
    render(
      <MemoryRouter>
        <ProjectDetail projectId="project-1" typesRegistry={typesRegistry} onClose={() => {}} canAdminActions />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Invoice now, report after payment" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmation" });
    expect(dialog).toHaveTextContent(/hold the WDO report until it is paid, and finish this service\?/);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText(/Invoice WPC-1 sent and service closed\. The report is held/)).toBeInTheDocument();
    expect(closedCalled).toBe(1);
  });

  it("shows a retry message if auto-close fails after a clean held send, and never auto-closes on uncertain email", async () => {
    let closeCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1") {
        return response({
          project: { ...baseProject, report_payment_hold_available: true },
          photos: [],
          closeoutPreview: { canClose: true, billing: { required: false }, followup: { required: false }, serviceCompletion: { willCompleteService: true } },
        });
      }
      if (path.endsWith("/activity")) return response({ activity: [] });
      if (path.endsWith("/send-with-invoice")) {
        const body = JSON.parse(opts.body);
        return body.dry_run
          ? response({ dry_run: true, invoice: { id: "inv-1", invoice_number: "WPC-1", total: 175, created: false, billing_fingerprint: "fp-1" }, email_routing: { recipient: "synthetic@example.invalid" }, report_hold_release: { recipient: "synthetic@example.invalid", copies: [] } })
          : response({ sent: true, report_held: true, invoice: { invoice_number: "WPC-1" }, channels: { email: { ok: true } } });
      }
      if (path === "/admin/projects/project-1/close") {
        closeCalls += 1;
        return response({ error: "Close failed" }, 500);
      }
      throw new Error("Unexpected synthetic project request: " + path);
    }));
    render(
      <MemoryRouter>
        <ProjectDetail projectId="project-1" typesRegistry={typesRegistry} onClose={() => {}} canAdminActions />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Invoice now, report after payment" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    expect(await screen.findByText(/report is held, but the service could not be closed\. Tap Close project to retry/)).toBeInTheDocument();
    expect(closeCalls).toBe(1);
  });

  it("displays the hold unavailable reason when the server reports report_payment_hold_available is false", async () => {
    stubProject({
      ...baseProject,
      report_payment_hold_available: false,
      report_payment_hold_unavailable_reason: "Customer has account credit — use Send report + invoice.",
    });
    expect(await screen.findByText("Customer has account credit — use Send report + invoice.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Invoice now, report after payment" })).not.toBeInTheDocument();
  });

  it("auto-closes the project and open linked visit after a clean normal Send report + invoice (even when pre-send billing was unresolved)", async () => {
    let sent = false;
    let closedCalled = 0;
    let projectStatus = "draft";
    const onChanged = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1") {
        return response({
          project: { ...baseProject, status: projectStatus },
          photos: [],
          closeoutPreview: {
            canClose: sent && projectStatus !== "closed",
            billing: { required: true, resolved: sent },
            followup: { required: false, unsupported: false },
            serviceCompletion: { willCompleteService: true },
          },
        });
      }
      if (path.endsWith("/activity")) return response({ activity: [] });
      if (path.endsWith("/send-with-invoice")) {
        const body = JSON.parse(opts.body);
        if (body.dry_run) {
          return response({
            dry_run: true,
            invoice: { id: "inv-1", invoice_number: "WPC-1", total: 200, created: false },
            email_routing: { recipient: "synthetic@example.invalid" },
          });
        }
        sent = true;
        projectStatus = "sent";
        return response({
          sent: true,
          report_held: false,
          invoice: { invoice_number: "WPC-1" },
          channels: { email: { ok: true } },
        });
      }
      if (path === "/admin/projects/project-1/close" && opts.method === "POST") {
        closedCalled += 1;
        projectStatus = "closed";
        return response({ project: { ...baseProject, status: "closed" }, serviceCompleted: true });
      }
      throw new Error("Unexpected synthetic project request: " + path);
    }));
    render(
      <MemoryRouter>
        <ProjectDetail projectId="project-1" typesRegistry={typesRegistry} onClose={() => {}} onChanged={onChanged} canAdminActions />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Send report + invoice" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmation" });
    expect(dialog).toHaveTextContent(/together with the WDO report, and finish this service\?/);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText(/Report \+ invoice WPC-1 delivered and service closed/)).toBeInTheDocument();
    expect(closedCalled).toBe(1);
    expect(onChanged).toHaveBeenCalledWith({ visitCompleted: true });
  });

  it("never auto-closes a normal Send report + invoice when email outcome is uncertain", async () => {
    let closedCalled = 0;
    vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1") {
        return response({
          project: baseProject,
          photos: [],
          closeoutPreview: {
            canClose: true,
            billing: { required: false, resolved: true },
            followup: { required: false, unsupported: false },
            serviceCompletion: { willCompleteService: true },
          },
        });
      }
      if (path.endsWith("/activity")) return response({ activity: [] });
      if (path.endsWith("/send-with-invoice")) {
        const body = JSON.parse(opts.body);
        return body.dry_run
          ? response({ dry_run: true, invoice: { id: "inv-1", invoice_number: "WPC-1", total: 200, created: false }, email_routing: { recipient: "synthetic@example.invalid" } })
          : response({ sent: true, report_held: false, invoice: { invoice_number: "WPC-1" }, channels: { email: { ok: false, uncertain: true, error: "timeout" } } });
      }
      if (path === "/admin/projects/project-1/close") {
        closedCalled += 1;
        return response({ project: { ...baseProject, status: "closed" }, serviceCompleted: true });
      }
      throw new Error("Unexpected synthetic project request: " + path);
    }));
    render(
      <MemoryRouter>
        <ProjectDetail projectId="project-1" typesRegistry={typesRegistry} onClose={() => {}} canAdminActions />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Send report + invoice" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    expect(await screen.findByText(/Email delivery outcome is unknown — check that the customer got it before closing/)).toBeInTheDocument();
    expect(closedCalled).toBe(0);
  });

  it("skips auto-close when the post-send refetch shows the visit is no longer closeable", async () => {
    let sent = false;
    let closedCalled = 0;
    vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1") {
        return response({
          project: baseProject,
          photos: [],
          closeoutPreview: {
            canClose: !sent,
            billing: { required: false, resolved: true },
            followup: { required: false, unsupported: false },
            serviceCompletion: { willCompleteService: !sent },
          },
        });
      }
      if (path.endsWith("/activity")) return response({ activity: [] });
      if (path.endsWith("/send-with-invoice")) {
        const body = JSON.parse(opts.body);
        if (body.dry_run) {
          return response({ dry_run: true, invoice: { id: "inv-1", invoice_number: "WPC-1", total: 200, created: false }, email_routing: { recipient: "synthetic@example.invalid" } });
        }
        sent = true;
        return response({ sent: true, report_held: false, invoice: { invoice_number: "WPC-1" }, channels: { email: { ok: true } } });
      }
      if (path === "/admin/projects/project-1/close") {
        closedCalled += 1;
        return response({ project: { ...baseProject, status: "closed" }, serviceCompleted: true });
      }
      throw new Error("Unexpected synthetic project request: " + path);
    }));
    render(
      <MemoryRouter>
        <ProjectDetail projectId="project-1" typesRegistry={typesRegistry} onClose={() => {}} canAdminActions />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Send report + invoice" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    expect(await screen.findByText(/Report \+ invoice WPC-1 delivered/)).toBeInTheDocument();
    expect(closedCalled).toBe(0);
  });

  it("auto-closes on report-only Send report when billing is already resolved and surfaces retry notice on close failure", async () => {
    let closeCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/projects/project-1") {
        return response({
          project: baseProject,
          photos: [],
          closeoutPreview: {
            canClose: true,
            billing: { required: false, resolved: true },
            followup: { required: false, unsupported: false },
            serviceCompletion: { willCompleteService: true },
          },
        });
      }
      if (path.endsWith("/activity")) return response({ activity: [] });
      if (path.endsWith("/send")) {
        const body = JSON.parse(opts.body);
        return body.dry_run
          ? response({ dry_run: true, email_routing: { recipient: "synthetic@example.invalid" } })
          : response({ sent: true, channels: { email: { ok: true } } });
      }
      if (path === "/admin/projects/project-1/close") {
        closeCalls += 1;
        return response({ error: "Close failed" }, 500);
      }
      throw new Error("Unexpected synthetic project request: " + path);
    }));
    render(
      <MemoryRouter>
        <ProjectDetail projectId="project-1" typesRegistry={typesRegistry} onClose={() => {}} canAdminActions />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Send report" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirmation" });
    expect(dialog).toHaveTextContent(/Send report to customer and finish this service\?/);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText(/The report was delivered, but the service could not be closed\. Tap Close project to retry/)).toBeInTheDocument();
    expect(closeCalls).toBe(1);
  });
});
