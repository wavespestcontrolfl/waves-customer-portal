// @vitest-environment jsdom
// The report editor: what it refuses, what it tells the person, and what it sends.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
const PEST = { ...WDO, project_type: "one_time_pest_treatment", title: "Pest report", wdo_signature: null, findings: { areas_treated: "Kitchen" }, service_record_id: "sr1" };
const CLOSEOUT = { canClose: true, billing: { required: false }, followup: { required: false }, serviceCompletion: { willCompleteService: false } };
const ROUTING = { recipient: "customer@example.invalid" };
const FINISHES_SERVICE = { ...CLOSEOUT, serviceCompletion: { willCompleteService: true, serviceType: "WDO Inspection", status: "confirmed" } };

let detail; let activity; let answers; let calls; let onChanged;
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
  activity = []; answers = {}; calls = []; onChanged = vi.fn();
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
    if (path === "/admin/projects/p1/activity") return reply({ activity });
    if (path === "/admin/dispatch/products/catalog") return reply({ products: [] });
    if (path.endsWith("/url")) return reply({ url: "data:image/png;base64,AA==" });
    if (body?.dry_run) return reply({ invoice: { id: "inv1", invoice_number: "WPC-1", total: 150 }, email_routing: ROUTING });
    return reply({ sent: true, success: true, channels: { email: { ok: true } } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

describe("history", () => {
  it("opens the report when only its history cannot be read, and reads it again on request", async () => {
    answers["GET /activity"] = () => reply({ error: "down" }, 500);
    await openEditor({ ...WDO });
    expect(screen.getByText("Could not load the history.")).toBeInTheDocument();
    expect(screen.queryByText("No activity recorded yet.")).toBeNull();
    delete answers["GET /activity"];
    fireEvent.click(button("Try again"));
    expect(await screen.findByText("No activity recorded yet.")).toBeInTheDocument();
  });

  it("names what happened in words", async () => {
    activity = [
      "project_report_copy_sent", "project_report_delivery_failed", "project_report_readiness_override", "project_report_question_asked",
      "project_wdo_signed", "project_wdo_signature_cleared", "project_wdo_signature_stale", "project_wdo_marked_sent_outside",
      "project_prep_expiry_set", "project_prep_expiry_cleared",
    ].map((action, id) => ({ id, action, description: "Synthetic", created_at: "2026-12-10T15:00:00.000Z" }));
    await openEditor({ ...WDO });
    expect(screen.getByText("Signature out of date")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/project_[a-z]/);
  });
});

describe("closing", () => {
  it("does not close over edits that are not saved", async () => {
    await openEditor({ ...WDO });
    retitle("Changed");
    fireEvent.click(button("Close project"));
    expect(await screen.findByText(/Save your changes first\. Closing uses the saved report/)).toBeInTheDocument();
    expect(sent("POST", "/close")).toHaveLength(0);
  });

  it("says in view why it cannot close yet", async () => {
    await openEditor({ ...PEST }, { closeoutPreview: { ...CLOSEOUT, canClose: false, billing: { required: true, resolved: false, amount: 150 } } });
    expect(screen.getByText("Invoice not sent $150. Create or collect the invoice before closing this project.")).toBeInTheDocument();
    expect(button("Close project")).toBeDisabled();
  });

  it("is locked from the first tap, and asks from a fresh closeout", async () => {
    await openEditor({ ...WDO });
    detail.closeoutPreview = FINISHES_SERVICE;
    fireEvent.click(button("Close project"));
    expect(button("Close project")).toBeDisabled();
    expect(await screen.findByRole("dialog")).toHaveTextContent("Service: complete WDO Inspection");
    fireEvent.click(inDialog("Close project"));
    expect(await screen.findByText(/^Project closed\./)).toBeInTheDocument();
    expect(sent("POST", "/close")).toHaveLength(1);
  });

  it("says why when the visit was cancelled meanwhile", async () => {
    await openEditor({ ...WDO });
    detail.closeoutPreview = { ...CLOSEOUT, canClose: false, serviceCompletion: { status: "cancelled" } };
    fireEvent.click(button("Close project"));
    expect(await screen.findByText("This project cannot close while the linked service is cancelled.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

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

  it("puts the send that waits for payment first", async () => {
    await openEditor({ ...WDO, report_payment_hold_available: true });
    expect(within(button("Send report").parentElement).getAllByRole("button").map((each) => each.textContent))
      .toEqual(["Invoice now, report after payment", "Send report + invoice", "Send report"]);
  });

  it("offers no second invoice while the report is held, only its release", async () => {
    await openEditor({ ...WDO, status: "sent", report_hold_status: "held", report_payment_hold_available: false });
    expect(screen.queryByRole("button", { name: "Send report + invoice" })).toBeNull();
    expect(button("Resend report")).toBeEnabled();
  });

  it("keeps Save in the bar that stays in view", async () => {
    await openEditor({ ...WDO });
    expect(button("Save changes").closest(".sticky")).toContainElement(button("Close"));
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

describe("writing with AI", () => {
  it("locks saving and sending until the draft is in", async () => {
    let finish;
    answers["POST /ai-write"] = () => new Promise((resolve) => { finish = () => resolve(reply({ report: "Drafted text" })); });
    await openEditor({ ...PEST });
    retitle("Changed");
    fireEvent.click(button("Write with AI"));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    for (const name of ["Save changes", "Send report", "Send report + invoice", "Close project"]) expect(button(name)).toBeDisabled();
    await act(async () => finish());
    expect(await screen.findByText("AI draft saved.")).toBeInTheDocument();
    expect(sent("PUT", "")[0].body).toMatchObject({ title: "Changed", recommendations: "Drafted text" });
  });

  it("is not offered on the two state documents", async () => {
    await openEditor({ ...WDO });
    expect(screen.queryByRole("button", { name: "Write with AI" })).toBeNull();
    cleanup();
    await openEditor({ ...WDO, project_type: "pre_treatment_termite_certificate", findings: {} });
    expect(screen.queryByRole("button", { name: "Write with AI" })).toBeNull();
  });
});

describe("photos and signature", () => {
  const photo = { id: "ph1", caption: "Old", category: "interior" };

  it("keeps the typed caption and says why when its save fails, and Enter saves once", async () => {
    let finish;
    answers["PUT /photos/ph1"] = () => new Promise((resolve) => { finish = () => resolve(reply({ error: "This report is being sent." }, 409)); });
    await openEditor({ ...WDO }, { photos: [photo] });
    fireEvent.click(button("Edit caption"));
    const box = screen.getByPlaceholderText("Photo caption");
    fireEvent.change(box, { target: { value: "New" } });
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    await act(async () => finish());
    expect(await screen.findByText("This report is being sent.")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Photo caption")).toHaveValue("New");
    expect(sent("PUT", "/photos/ph1")).toHaveLength(1);
  });

  it("tells the list about a removed photo", async () => {
    await openEditor({ ...WDO }, { photos: [photo] });
    fireEvent.click(button("Remove photo"));
    await screen.findByRole("dialog");
    fireEvent.click(inDialog("Remove"));
    expect(await screen.findByText("Photo removed.")).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("asks for a save before the licensee signs", async () => {
    await openEditor({ ...WDO, wdo_signature: null });
    expect(screen.queryByText(/Save your changes first/)).toBeNull();
    retitle("Changed");
    expect(screen.getByText(/Save your changes first\. The signature covers the saved report\./)).toBeInTheDocument();
  });
});

describe("certificate numbers", () => {
  const CERT = { ...WDO, project_type: "pre_treatment_termite_certificate", findings: { product_name: "Termidor SC", square_footage: "1000", concentration_pct: "0.060", gallons_applied: "100", builder_contractor: "Synthetic Homes" } };
  const label = (key) => PROJECT_TYPES.pre_treatment_termite_certificate.findingsFields.find((field) => field.key === key).label;

  it("follow the treated area, and stay put when another field changes", async () => {
    await openEditor(structuredClone(CERT));
    fireEvent.change(screen.getAllByLabelText(label("square_footage"))[0], { target: { value: "2000" } });
    expect(screen.getAllByLabelText(label("gallons_applied"))[0]).toHaveValue("200");
    cleanup();
    await openEditor({ ...CERT, findings: { ...CERT.findings, gallons_applied: "" } });
    fireEvent.change(screen.getAllByLabelText(label("builder_contractor"))[0], { target: { value: "Other Homes" } });
    expect(screen.getAllByLabelText(label("gallons_applied"))[0]).toHaveValue("");
  });
});
