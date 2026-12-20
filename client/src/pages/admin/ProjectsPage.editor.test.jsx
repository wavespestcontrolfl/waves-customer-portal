// @vitest-environment jsdom
// The report editor: what it refuses, what it tells the person, and what it sends.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_TYPES } from "../../../../server/services/project-types.js";

vi.mock("../../hooks/useIsMobile", () => ({ default: () => true }));
vi.mock("../../components/admin/IssueWarrantyDialog", () => ({ IssueWarrantyAction: () => null }));
vi.mock("../../components/tech/WdoIntelligenceBar", () => ({ default: () => null }));
vi.mock("../../components/tech/WdoSignaturePad", () => ({ default: ({ waitReason }) => <p>Signature pad. {waitReason}</p> }));
vi.mock("../ProjectReportViewPage", () => ({ parseSections: () => null, TERMITE_COMPLIANCE_SECTIONS: [], TermiteNoticeSticker: () => null, CertificateOfCompliance: () => null }));

import { ProjectDetail } from "./ProjectsPage";

const SIGNED = { signed: true, content_stale: false };
const WDO = {
  id: "p1", project_type: "wdo_inspection", customer_id: "c1", customer_name: "Synthetic customer", title: "WDO report", status: "draft",
  project_date: "2026-12-10", recommendations: "", wdo_signature: SIGNED,
  findings: { property_address: "1 Example Way", wdo_finding: "No visible signs of WDO observed", inspection_scope: "Interior and exterior" },
};
const CLOSEOUT = { canClose: true, billing: { required: false }, followup: { required: false }, serviceCompletion: { willCompleteService: false } };
const ROUTING = { recipient: "customer@example.invalid" };
const FINISHES_SERVICE = { ...CLOSEOUT, serviceCompletion: { willCompleteService: true, serviceType: "WDO Inspection", status: "confirmed" } };

let detail; let answers; let calls; let onChanged;
const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data, blob: async () => new Blob([]) });
const sent = (method, path) => calls.filter((call) => call.method === method && call.path === `/admin/projects/p1${path}`);
const button = (name) => screen.getByRole("button", { name });
const inDialog = (name) => within(screen.getByRole("dialog")).getByRole("button", { name });

async function openEditor(project, over = {}) {
  detail = { project, photos: [], closeoutPreview: CLOSEOUT, ...over };
  render(<MemoryRouter><ProjectDetail projectId="p1" typesRegistry={PROJECT_TYPES} onClose={() => {}} onChanged={onChanged} canAdminActions /></MemoryRouter>);
  await screen.findByLabelText("Report title");
}
const retitle = (value) => fireEvent.change(screen.getByLabelText("Report title"), { target: { value } });

beforeEach(() => {
  answers = {}; calls = []; onChanged = vi.fn();
  vi.stubGlobal("React", React);
  localStorage.setItem("waves_admin_token", "synthetic-token");
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const path = String(url).replace(/^\/api/, "");
    const method = options.method || "GET";
    const body = typeof options.body === "string" ? JSON.parse(options.body) : null;
    calls.push({ method, path, body });
    const answer = answers[`${method} ${path.replace("/admin/projects/p1", "")}`];
    if (answer) return answer(body);
    if (path === "/admin/projects/p1" && method === "PUT") { Object.assign(detail.project, body); return reply({ project: detail.project }); }
    if (path === "/admin/projects/p1") return reply(structuredClone(detail));
    if (path === "/admin/projects/p1/activity") return reply({ activity: [] });
    if (path === "/admin/dispatch/products/catalog") return reply({ products: [] });
    if (path.endsWith("/url")) return reply({ url: "data:image/png;base64,AA==" });
    if (body?.dry_run) return reply({ invoice: { id: "inv1", invoice_number: "WPC-1", total: 150 }, email_routing: ROUTING });
    return reply({ sent: true, success: true, channels: { email: { ok: true } } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

describe("sending", () => {
  it("asks from the report as it was just saved", async () => {
    await openEditor({ ...WDO });
    retitle("Changed");
    answers["PUT "] = (body) => { detail = { ...detail, project: { ...detail.project, ...body }, closeoutPreview: FINISHES_SERVICE }; return reply({ project: detail.project }); };
    fireEvent.click(button("Send report"));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Send report to customer and finish this service?");
    expect(sent("PUT", "")[0].body.title).toBe("Changed");
  });

  it("asks for a resend, and says so to the server, when the report went out meanwhile", async () => {
    await openEditor({ ...WDO });
    retitle("Changed");
    answers["PUT "] = (body) => { detail = { ...detail, project: { ...detail.project, ...body, status: "sent" } }; return reply({ project: detail.project }); };
    fireEvent.click(button("Send report"));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Resend report to customer?");
    fireEvent.click(inDialog("Send"));
    await waitFor(() => expect(sent("POST", "/send").at(-1).body).toMatchObject({ expected_sent: true }));
  });

  for (const [name, path] of [["Send report", "/send"], ["Send report + invoice", "/send-with-invoice"]]) {
    it(`"${name}" reads the report again when the connection drops, and warns before a second copy`, async () => {
      await openEditor({ ...WDO });
      answers[`POST ${path}`] = (body) => {
        if (body.dry_run) return reply({ invoice: { id: "inv1", total: 150 }, email_routing: ROUTING });
        detail.project = { ...detail.project, status: "sent" };
        throw new TypeError("Failed to fetch");
      };
      fireEvent.click(button(name));
      await screen.findByRole("dialog");
      fireEvent.click(inDialog("Send"));
      expect(await screen.findByText(/The send did not finish, so the customer may already have the report/)).toBeInTheDocument();
      expect(button("Resend report")).toBeEnabled();
      expect(sent("POST", path).filter((call) => !call.body.dry_run)).toHaveLength(1);
    });

    it(`"${name}" shows the server's own reason when it refuses`, async () => {
      await openEditor({ ...WDO });
      answers[`POST ${path}`] = (body) => (body.dry_run ? reply({ invoice: { id: "inv1", total: 150 }, email_routing: ROUTING }) : reply({ error: "This report is being sent." }, 409));
      fireEvent.click(button(name));
      await screen.findByRole("dialog");
      fireEvent.click(inDialog("Send"));
      expect(await screen.findByText("This report is being sent.")).toBeInTheDocument();
    });

    it(`"${name}" warns when the last email's outcome is unknown`, async () => {
      await openEditor({ ...WDO, delivery_channels: { email: { ok: false, uncertain: true, error: "timeout" } } });
      fireEvent.click(button(name));
      expect(await screen.findByRole("dialog")).toHaveTextContent("The customer may get this report twice.");
    });

    it(`"${name}" shows the review notes first`, async () => {
      await openEditor({ ...WDO, recommendations: "We guarantee the result." });
      fireEvent.click(button(name));
      expect(await screen.findByRole("dialog")).toHaveTextContent("Review: Avoid overpromising language");
    });

    it(`"${name}" stops on a Section 2 answer that contradicts its text`, async () => {
      await openEditor({ ...WDO, findings: { ...WDO.findings, live_wdo: "Termites at the garage door" } });
      fireEvent.click(button(name));
      expect(await screen.findByText(/^Required compliance fields must be completed.*Section 2 contradiction/)).toBeInTheDocument();
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
    });
  }

  it("asks no review question on a clean WDO report", async () => {
    await openEditor({ ...WDO, findings: { ...WDO.findings, inspection_scope: "All visible areas" } });
    fireEvent.click(button("Send report"));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Email to: customer@example.invalid");
  });

  it("names the third party that pays", async () => {
    await openEditor({ ...WDO });
    answers["POST /send-with-invoice"] = () => reply({ invoice: { id: "inv1", total: 150 }, email_routing: { ...ROUTING, payer_billed: true, payer: "ap@example.invalid" } });
    fireEvent.click(button("Send report + invoice"));
    const question = await screen.findByRole("dialog");
    expect(question).toHaveTextContent("The invoice goes to ap@example.invalid, who pays for this service. The customer gets only the WDO report.");
    expect(question).not.toHaveTextContent("pay links");
  });

  it("says in view why the sends are off", async () => {
    await openEditor({ ...WDO, wdo_signature: { ...SIGNED, content_stale: true } });
    expect(screen.getByText(/The report changed after it was signed\. The licensee must sign it again/)).toBeInTheDocument();
    expect(button("Send report")).toBeDisabled();
  });

  it("lists only the ways a report went out", async () => {
    await openEditor({ ...WDO, delivery_status: "partial", delivery_channels: { email: { ok: true }, sms: { ok: false, error: "No phone on file" }, release_filing: { content_hash: "x" }, release_bell: true } });
    const panel = screen.getByText("Delivery status: partial").parentElement;
    expect(panel).toHaveTextContent("Email");
    expect(panel).toHaveTextContent("No phone on file");
    expect(panel).not.toHaveTextContent(/release/i);
  });
});
