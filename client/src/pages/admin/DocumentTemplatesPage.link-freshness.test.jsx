// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DocumentTemplatesPage from "./DocumentTemplatesPage";
import { adminFetch } from "../../lib/adminFetch";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
const ok = (data) => ({ ok: true, status: 200, json: async () => data });

const BORA_TEMPLATE = {
  templateKey: "service_agreement.bora_care",
  name: "Bora-Care Treatment Agreement",
  category: "service_agreement",
  documentType: "service_agreement",
  status: "active",
  requiresSignature: true,
  defaultDeliveryChannel: "email",
  variables: ["customer.name", "customer.address", "service.date"],
  tags: ["bora_care", "attic"],
};

const DRAFT_TEMPLATE = {
  templateKey: "service_agreement.termite_annual_protection",
  name: "Annual Termite Agreement",
  category: "service_agreement",
  documentType: "service_agreement",
  status: "draft",
  requiresSignature: true,
  defaultDeliveryChannel: "email",
  variables: ["customer.name"],
  tags: ["termite"],
};

const ACTIVE_ALPHA = {
  id: "aaaaaaaa-0000-4000-8000-000000000001",
  firstName: "Synthetic",
  lastName: "Alpha",
  email: "alpha@example.test",
  phone: "+19415550101",
  active: true,
};
const ACTIVE_BETA = {
  id: "bbbbbbbb-0000-4000-8000-000000000002",
  firstName: "Synthetic",
  lastName: "Beta",
  email: "beta@example.test",
  phone: "+19415550102",
  active: true,
};
const INACTIVE_ADAM = {
  id: "cccccccc-0000-4000-8000-000000000003",
  firstName: "Adam",
  lastName: "Martinez",
  email: "adam.test@example.test",
  phone: "+19415550103",
  active: false,
};

let creates;
let sends;
let holdFirstSend;
let nextSendResponse;

function installFetch() {
  creates = [];
  sends = [];
  nextSendResponse = null;
  adminFetch.mockImplementation(async (path, options = {}) => {
    if (path.startsWith("/admin/document-templates?")) {
      return ok({ templates: [BORA_TEMPLATE, DRAFT_TEMPLATE] });
    }
    if (path === `/admin/document-templates/${BORA_TEMPLATE.templateKey}`) {
      return ok({
        template: {
          ...BORA_TEMPLATE,
          activeVersion: {
            versionNumber: 1,
            title: "Bora-Care Wood Treatment Agreement",
            body: "Customer: {{customer.name}}\nTreatment date: {{service.date}}",
          },
        },
        versions: [],
      });
    }
    if (path === `/admin/document-templates/${DRAFT_TEMPLATE.templateKey}`) {
      return ok({
        template: {
          ...DRAFT_TEMPLATE,
          activeVersion: { versionNumber: 1, title: "Annual Termite", body: "Customer: {{customer.name}}" },
        },
        versions: [],
      });
    }
    if (path.startsWith("/admin/customers?")) {
      if (path.includes("Alpha")) return ok({ customers: [ACTIVE_ALPHA] });
      if (path.includes("Beta")) return ok({ customers: [ACTIVE_BETA] });
      if (path.includes("Adam")) return ok({ customers: [INACTIVE_ADAM] });
      return ok({ customers: [] });
    }
    if (path.endsWith("/contracts") && options.method === "POST") {
      creates.push(options.body);
      return ok({
        contract: { id: `contract-${creates.length}`, status: "draft" },
        signingUrl: null,
      });
    }
    if (path.endsWith("/send") && options.method === "POST") {
      sends.push({ path, body: options.body });
      if (holdFirstSend && sends.length === 1) await holdFirstSend.promise;
      if (nextSendResponse) {
        const res = nextSendResponse;
        nextSendResponse = null;
        return res;
      }
      return ok({
        ok: true,
        contract: { id: `contract-${creates.length}`, status: "sent" },
        deliveries: options.body.channels.map((channel) => ({ channel, ok: true })),
      });
    }
    throw new Error(`Unexpected synthetic request ${path}`);
  });
}

async function pickCustomer(term, nameRegex) {
  fireEvent.change(screen.getByLabelText("Customer"), { target: { value: term } });
  fireEvent.click(await screen.findByRole("button", { name: nameRegex }));
}

beforeEach(async () => {
  holdFirstSend = null;
  Element.prototype.scrollIntoView = vi.fn();
  installFetch();
  render(<DocumentTemplatesPage />);
  await screen.findByRole("button", { name: /Bora-Care Treatment Agreement/ });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe("Contracts Templates search-only list & direct send flow", () => {
  it("removes category tabs, Template library header, and active/service_agreement/E-sign/slug clutter", async () => {
    expect(screen.queryByText("Template library")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Agreements" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Outlines" })).not.toBeInTheDocument();
    expect(screen.queryByText("service_agreement")).not.toBeInTheDocument();
    expect(screen.queryByText("E-sign")).not.toBeInTheDocument();
    expect(screen.queryByText("active")).not.toBeInTheDocument();
    expect(screen.queryByText("service_agreement.bora_care")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Create link/i })).not.toBeInTheDocument();
    // Non-active templates keep their Draft status pill.
    expect(screen.getByText("draft")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Search templates"), { target: { value: "bora" } });
    expect(screen.getByRole("button", { name: /Bora-Care Treatment Agreement/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Annual Termite Agreement/ })).not.toBeInTheDocument();
  });

  it("sends Bora-Care via Email & SMS in one flow using draftOnly + /send and blank date + Today chip", async () => {
    fireEvent.click(screen.getByRole("button", { name: /Bora-Care Treatment Agreement/ }));
    const dateInput = await screen.findByLabelText("Treatment date");
    expect(dateInput).toHaveValue("");

    await pickCustomer("Alpha", /Synthetic Alpha/);
    expect(screen.getByRole("button", { name: "Send email" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    expect(dateInput.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    fireEvent.click(screen.getByRole("button", { name: "Both" }));
    fireEvent.click(screen.getByRole("button", { name: "Send email & SMS" }));

    expect(await screen.findByText("Sent by email and SMS.")).toBeInTheDocument();
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({
      customerId: ACTIVE_ALPHA.id,
      draftOnly: true,
      values: { service: { date: dateInput.value } },
    });
    expect(creates[0].recipientEmail).toBeUndefined();
    expect(creates[0].recipientPhone).toBeUndefined();
    expect(sends).toEqual([
      { path: "/admin/contracts/contract-1/send", body: { channels: ["email", "sms"] } },
    ]);
  });

  it("blocks inactive customers inline with an honest message and View customer link", async () => {
    fireEvent.click(screen.getByRole("button", { name: /Bora-Care Treatment Agreement/ }));
    await screen.findByLabelText("Treatment date");
    fireEvent.click(screen.getByRole("button", { name: "Today" }));

    await pickCustomer("Adam", /Adam Martinez/);
    expect(screen.getByText(/This customer is inactive/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /View customer/i })).toHaveAttribute(
      "href",
      `/admin/customers?customerId=${INACTIVE_ADAM.id}`,
    );
    expect(screen.getByRole("button", { name: "Send email" })).toBeDisabled();
    expect(creates).toHaveLength(0);
  });

  it("explains partial delivery clearly and warns before sending a replacement link", async () => {
    fireEvent.click(screen.getByRole("button", { name: /Bora-Care Treatment Agreement/ }));
    await screen.findByLabelText("Treatment date");
    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    await pickCustomer("Alpha", /Synthetic Alpha/);
    fireEvent.click(screen.getByRole("button", { name: "Both" }));

    nextSendResponse = ok({
      ok: true,
      contract: { id: "contract-1", status: "sent" },
      deliveries: [
        { channel: "email", ok: true },
        { channel: "sms", ok: false, error: "Recipient opted out" },
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: "Send email & SMS" }));
    expect(await screen.findByText(/Email sent\. SMS failed \(Recipient opted out\)\. The emailed link still works\./)).toBeInTheDocument();
    expect(screen.getByText(/Sending a new link replaces the earlier link/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send new link to both" })).toBeInTheDocument();
  });

  it("drops a late send response when the operator switches customers mid-flight", async () => {
    let release;
    holdFirstSend = { promise: new Promise((resolve) => { release = resolve; }) };

    fireEvent.click(screen.getByRole("button", { name: /Bora-Care Treatment Agreement/ }));
    await screen.findByLabelText("Treatment date");
    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    await pickCustomer("Alpha", /Synthetic Alpha/);
    fireEvent.click(screen.getByRole("button", { name: "Send email" }));

    await waitFor(() => expect(sends).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Clear selected customer" }));
    await pickCustomer("Beta", /Synthetic Beta/);
    release();

    expect(await screen.findByText(/The customer or document changed while sending/i)).toBeInTheDocument();
    expect(screen.queryByText("Sent by email.")).not.toBeInTheDocument();
  });
});
