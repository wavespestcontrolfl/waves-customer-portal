// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DocumentTemplatesPage from "./DocumentTemplatesPage";
import DocumentRequestsPage from "./DocumentRequestsPage";
import { adminFetch } from "../../lib/adminFetch";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
// The customer search reads parsed answers through the shared helper.
vi.mock("../../utils/admin-fetch", async (original) => ({
  ...(await original()),
  adminFetch: async (...args) => {
    const reply = await adminFetch(...args);
    if (!reply.ok) throw new Error("refused");
    return reply.json();
  },
}));
vi.setConfig({ testTimeout: 15000 });
const ok = (data) => ({ ok: true, status: 200, json: async () => data });

const BORA_TEMPLATE = {
  templateKey: "service_agreement.bora_care",
  name: "Bora-Care Treatment Agreement",
  category: "service_agreement",
  documentType: "service_agreement",
  status: "active",
  requiresSignature: true,
  defaultDeliveryChannel: "email",
  thirdPartyAllowed: true,
  variables: ["customer.name", "customer.address", "service.date"],
  tags: ["bora_care"],
};

const FDACS_TEMPLATE = {
  templateKey: "consumer_notice.fdacs_13692",
  name: "Consumer Notice Form (FDACS-13692)",
  category: "consumer_notice",
  documentType: "consumer_notice",
  status: "active",
  requiresSignature: true,
  defaultDeliveryChannel: "email",
  thirdPartyAllowed: false,
  variables: ["customer.name"],
  tags: ["fdacs"],
};

const ALPHA = {
  id: "aaaaaaaa-0000-4000-8000-000000000001",
  firstName: "Synthetic",
  lastName: "Alpha",
  email: "alpha@example.test",
  phone: "+19415550101",
  address: "100 Main St, Sarasota, FL 34236",
  active: true,
};

const BETA = {
  id: "bbbbbbbb-0000-4000-8000-000000000002",
  firstName: "Synthetic",
  lastName: "Beta",
  email: "beta@example.test",
  phone: "+19415550102",
  address: "200 Oak Ave, Bradenton, FL 34205",
  active: true,
};

function installTemplatesFetch({ thirdPartyEnabled }) {
  const creates = [];
  const sends = [];
  adminFetch.mockImplementation(async (path, options = {}) => {
    if (path.startsWith("/admin/document-templates?")) {
      return ok({ thirdPartyEnabled, templates: [BORA_TEMPLATE, FDACS_TEMPLATE] });
    }
    if (path === `/admin/document-templates/${BORA_TEMPLATE.templateKey}`) {
      return ok({
        thirdPartyEnabled,
        template: {
          ...BORA_TEMPLATE,
          activeVersion: {
            versionNumber: 1,
            title: BORA_TEMPLATE.name,
            body: "Customer: {{customer.name}}\nTreatment date: {{service.date}}",
          },
        },
        versions: [],
      });
    }
    if (path === `/admin/document-templates/${FDACS_TEMPLATE.templateKey}`) {
      return ok({
        thirdPartyEnabled,
        template: {
          ...FDACS_TEMPLATE,
          activeVersion: { versionNumber: 1, title: FDACS_TEMPLATE.name, body: "FDACS notice" },
        },
        versions: [],
      });
    }
    if (path.startsWith("/admin/customers?")) {
      if (path.includes("Alpha")) return ok({ customers: [ALPHA] });
      if (path.includes("Beta")) return ok({ customers: [BETA] });
      return ok({ customers: [] });
    }
    if (path.endsWith("/contracts") && options.method === "POST") {
      creates.push(options.body);
      return ok({ contract: { id: `contract-${creates.length}`, status: "draft" }, signingUrl: null });
    }
    if (path.endsWith("/send") && options.method === "POST") {
      sends.push({ path, body: options.body });
      return ok({
        ok: true,
        contract: { id: `contract-${creates.length}`, status: "sent" },
        deliveries: options.body.channels.map((channel) => ({ channel, ok: true })),
      });
    }
    throw new Error(`Unexpected synthetic request ${path}`);
  });
  return { creates, sends };
}

async function pickCustomer(term, nameRegex) {
  fireEvent.change(screen.getByLabelText("Customer"), { target: { value: term } });
  fireEvent.click(await screen.findByRole("button", { name: nameRegex }));
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe("Contracts third-party email-only send flow", () => {
  it("hides the Send to / Third party toggle when the server gate is off", async () => {
    installTemplatesFetch({ thirdPartyEnabled: false });
    render(<DocumentTemplatesPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Bora-Care Treatment Agreement/ }));
    await screen.findByLabelText("Treatment date");
    expect(screen.queryByRole("group", { name: "Send to" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Third party" })).not.toBeInTheDocument();
  });

  it("forces email-only, requires authority confirmation, posts third-party payload, and resets on customer switch", async () => {
    const { creates, sends } = installTemplatesFetch({ thirdPartyEnabled: true });
    render(<DocumentTemplatesPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Bora-Care Treatment Agreement/ }));
    await screen.findByLabelText("Treatment date");
    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    await pickCustomer("Alpha", /Synthetic Alpha/);

    fireEvent.click(screen.getByRole("button", { name: "Third party" }));

    expect(screen.getByRole("button", { name: "SMS" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Both" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send email" })).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Recipient full name"), { target: { value: "Jordan Smith" } });
    fireEvent.change(screen.getByLabelText("Role"), { target: { value: "property_manager" } });
    fireEvent.change(screen.getByLabelText("Recipient email"), { target: { value: "jordan@pm.example" } });

    const summaryBox = screen.getByText(/Confirm third-party recipient/i).parentElement;
    expect(summaryBox).toHaveTextContent("100 Main St, Sarasota, FL 34236");
    expect(summaryBox).toHaveTextContent("jordan@pm.example");
    expect(summaryBox).toHaveTextContent("Email only.");

    // Still disabled until authority checkbox is confirmed.
    expect(screen.getByRole("button", { name: "Send email" })).toBeDisabled();

    fireEvent.click(screen.getByLabelText(/I confirm this recipient is authorized to sign for Synthetic Alpha as Property manager\./i));
    expect(screen.getByRole("button", { name: "Send email" })).toBeEnabled();

    // Editing any third-party identity field clears authority confirmation until re-checked.
    fireEvent.change(screen.getByLabelText("Recipient email"), { target: { value: "jordan.updated@pm.example" } });
    expect(screen.getByRole("button", { name: "Send email" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Recipient email"), { target: { value: "jordan@pm.example" } });
    expect(screen.getByRole("button", { name: "Send email" })).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/I confirm this recipient is authorized to sign for Synthetic Alpha as Property manager\./i));
    expect(screen.getByRole("button", { name: "Send email" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Send email" }));
    expect(await screen.findByText("Sent by email.")).toBeInTheDocument();
    expect(screen.getByText("Sent by email.")).not.toHaveClass("text-alert-fg");

    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({
      customerId: ALPHA.id,
      draftOnly: true,
      recipientType: "third_party",
      recipientName: "Jordan Smith",
      recipientRole: "property_manager",
      recipientEmail: "jordan@pm.example",
      authorityConfirmed: true,
    });
    expect(creates[0].recipientPhone).toBeUndefined();
    expect(sends).toEqual([
      { path: "/admin/contracts/contract-1/send", body: { channels: ["email"] } },
    ]);

    // Switching customer resets recipient mode back to Customer and clears third-party inputs.
    fireEvent.click(screen.getByRole("button", { name: "Clear selected customer" }));
    await pickCustomer("Beta", /Synthetic Beta/);
    const customerToggle = screen.getByRole("button", { name: "Customer" });
    expect(customerToggle).toHaveAttribute("aria-pressed", "true");
    expect(customerToggle).not.toHaveClass("ui-btn-primary");
    expect(screen.queryByLabelText("Recipient full name")).not.toBeInTheDocument();
  });

  it("disables Third party on non-allowlisted templates like FDACS-13692", async () => {
    installTemplatesFetch({ thirdPartyEnabled: true });
    render(<DocumentTemplatesPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Consumer Notice Form/ }));
    expect(await screen.findByText("This agreement must be sent directly to the customer.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Third party" })).toBeDisabled();
  });

  it("blocks sending instead of redirecting to the customer when the gate turns off mid-draft (P0)", async () => {
    let gateLive = true;
    const creates = [];
    adminFetch.mockImplementation(async (path, options = {}) => {
      if (path.startsWith("/admin/document-templates?")) {
        return ok({ thirdPartyEnabled: gateLive, templates: [BORA_TEMPLATE] });
      }
      if (path === `/admin/document-templates/${BORA_TEMPLATE.templateKey}`) {
        return ok({
          thirdPartyEnabled: gateLive,
          template: {
            ...BORA_TEMPLATE,
            activeVersion: { versionNumber: 1, title: BORA_TEMPLATE.name, body: "Customer: {{customer.name}}\nTreatment date: {{service.date}}" },
          },
          versions: [],
        });
      }
      if (path.startsWith("/admin/customers?")) return ok({ customers: [ALPHA] });
      if (path.endsWith("/contracts") && options.method === "POST") {
        creates.push(options.body);
        return ok({ contract: { id: "c-1", status: "draft" }, signingUrl: null });
      }
      throw new Error(`Unexpected request ${path}`);
    });

    render(<DocumentTemplatesPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Bora-Care Treatment Agreement/ }));
    await screen.findByLabelText("Treatment date");
    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    await pickCustomer("Alpha", /Synthetic Alpha/);

    fireEvent.click(screen.getByRole("button", { name: "Third party" }));
    fireEvent.change(screen.getByLabelText("Recipient full name"), { target: { value: "Jordan Smith" } });
    fireEvent.change(screen.getByLabelText("Recipient email"), { target: { value: "jordan@pm.example" } });
    fireEvent.click(screen.getByLabelText(/I confirm this recipient is authorized/i));
    expect(screen.getByRole("button", { name: "Send email" })).toBeEnabled();

    // Background focus refresh sees gate turned off.
    gateLive = false;
    fireEvent(window, new Event("focus"));

    expect(await screen.findByRole("alert")).toHaveTextContent(/Third-party sending is turned off/i);
    expect(screen.getByRole("button", { name: "Send email" })).toBeDisabled();
    expect(creates).toHaveLength(0);

    // Only an explicit click on "Switch to customer" re-enables sending to the customer.
    const switchButton = screen.getByRole("button", { name: "Switch to customer" });
    expect(switchButton).toHaveClass("ui-btn-primary");
    fireEvent.click(switchButton);
    expect(screen.getByRole("button", { name: "Send email" })).toBeEnabled();
  });
});

describe("DocumentRequestsPage third-party row display and SMS isolation", () => {
  const TP_REQUEST = {
    id: "req-tp-1",
    title: "Bora-Care Treatment Agreement",
    status: "sent",
    requestStatus: "open",
    contractType: "document_template",
    customerId: ALPHA.id,
    customer: { name: "Synthetic Alpha", email: ALPHA.email, phone: ALPHA.phone },
    recipientType: "third_party",
    recipientRole: "property_manager",
    recipientName: "Jordan Smith",
    recipientEmail: "jordan@pm.example",
    deliverySummary: { emailSent: 1, smsSent: 0 },
  };

  it("shows Third party badge + recipient summary and hides SMS action when gate is on", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/contracts/requests/stats") return ok({ stats: {} });
      if (path.startsWith("/admin/contracts/requests?")) {
        return ok({ thirdPartyEnabled: true, requests: [TP_REQUEST], total: 1, page: 1, limit: 100, totalPages: 1 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    render(<MemoryRouter><DocumentRequestsPage /></MemoryRouter>);
    expect(await screen.findByText("Third party")).toBeInTheDocument();
    expect(screen.getByText(/Sent to: Jordan Smith · Property manager · jordan@pm\.example/)).toBeInTheDocument();
    expect(screen.queryByText(ALPHA.email)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Email" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New link" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "SMS" })).not.toBeInTheDocument();
  });

  it("hides Email, Remind, and New link on third-party rows when the gate is off", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/contracts/requests/stats") return ok({ stats: {} });
      if (path.startsWith("/admin/contracts/requests?")) {
        return ok({ thirdPartyEnabled: false, requests: [TP_REQUEST], total: 1, page: 1, limit: 100, totalPages: 1 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    render(<MemoryRouter><DocumentRequestsPage /></MemoryRouter>);
    expect(await screen.findByText("Third party")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Email" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remind" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New link" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "SMS" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("shows quarantine notice, omits customer contact, and retains Cancel only on legacy_unverified rows", async () => {
    const LEGACY_REQUEST = {
      ...TP_REQUEST,
      id: "req-legacy-1",
      recipientType: "legacy_unverified",
      recipientRole: null,
      recipientEmail: "old.alt@example.test",
    };
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/contracts/requests/stats") return ok({ stats: {} });
      if (path.startsWith("/admin/contracts/requests?")) {
        return ok({ thirdPartyEnabled: true, requests: [LEGACY_REQUEST], total: 1, page: 1, limit: 100, totalPages: 1 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    render(<MemoryRouter><DocumentRequestsPage /></MemoryRouter>);
    expect(await screen.findByText("Unverified recipient")).toBeInTheDocument();
    expect(screen.getByText(/Quarantined alternate email \(old\.alt@example\.test\)\. Cancel and resend/)).toBeInTheDocument();
    expect(screen.queryByText(ALPHA.email)).not.toBeInTheDocument();
    expect(screen.queryByText(ALPHA.phone)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Email" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "SMS" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remind" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New link" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });
});
