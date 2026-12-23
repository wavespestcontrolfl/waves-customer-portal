// @vitest-environment jsdom
// The pop-up's message box has the buttons of the one in Messages (owner 2026-12-23): Rewrite, Quick Links, a photo and
// the mic, for technicians too, and a photo goes with no words to a customer, a lead or a visit's on-site contact.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CustomerSmsPanel from "./CustomerSmsPanel";
import { adminFetch } from "../../../utils/admin-fetch";

vi.mock("../../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../../../hooks/useIsMobile", () => ({ default: () => false }));
vi.mock("../AuthenticatedCallAudio", () => ({ default: () => null }));

const CUSTOMER = { id: "cust-a", firstName: "Avery", lastName: "Sample", phone: "+19415550101" };
const PHOTO = { url: "https://example.invalid/gate.png", key: "fixture/gate", fileName: "gate.png", size: 4, mimeType: "image/png", attachmentToken: "fixture-token" };
const LIBRARY = {
  links: [
    { key: "lib-1", name: "Lawn care page", url: "wavespestcontrol.com/lawn-care", clause: "Lawn care", category: "website" },
    { key: "lib-2", name: "Office review link", url: "g.page/r/sample", clause: "Review us", category: "reviews" },
  ],
  labels: [], referralPartners: [], techLinkTextsEnabled: true, consultationLinksEnabled: true,
};
const SENT = { sent: true, deliveryOutcome: "accepted", providerMessageId: "SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };

let answers;
const open = (props) => rtlRender(<CustomerSmsPanel customer={CUSTOMER} open onClose={vi.fn()} {...props} />, { wrapper: MemoryRouter });
const box = () => screen.findByRole("textbox", { name: /Message to/ });
const type = async (value) => fireEvent.change(await box(), { target: { value } });
const bodyOf = (path) => JSON.parse(adminFetch.mock.calls.find(([p]) => p === path)[1].body);
const addPhoto = async () => {
  fireEvent.focus(await box());
  const picker = screen.getByRole("button", { name: "Add a photo" }).parentElement.querySelector('input[type="file"]');
  fireEvent.change(picker, { target: { files: [new File(["gate"], "gate.png", { type: "image/png" })] } });
  await screen.findByRole("img", { name: "gate.png" });
};
const openLinks = async () => {
  fireEvent.focus(await box());
  fireEvent.click(screen.getByRole("button", { name: "Quick Links" }));
  const sheet = await screen.findByRole("dialog", { name: "Quick Links" });
  await within(sheet).findByText("Lawn care page");
  return sheet;
};
const send = () => fireEvent.click(screen.getByRole("button", { name: "Send" }));

beforeEach(() => {
  sessionStorage.clear();
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "staff-a", role: "admin" }));
  answers = { "/admin/communications/link-library": LIBRARY, "/admin/communications/sms": SENT, "/admin/leads/lead-1/send-sms": SENT };
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path) => {
    const answer = answers[path];
    if (answer instanceof Error) throw answer;
    return answer || { comms: [], messages: [] };
  });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ attachments: [PHOTO] }), { status: 200, headers: { "Content-Type": "application/json" } })));
  URL.createObjectURL = () => "blob:gate";
  URL.revokeObjectURL = () => {};
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the pop-up's message box", () => {
  it.each([["an admin", true], ["a technician", false]])("gives %s Rewrite, Quick Links and a photo", async (_who, isAdmin) => {
    open({ isAdmin });
    fireEvent.focus(await box());
    for (const name of ["Rewrite message in Waves tone", "Quick Links", "Add a photo"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it.each([
    ["a customer", {}, "/admin/communications/sms", { to: CUSTOMER.phone, customerId: "cust-a", body: "" }],
    ["a lead", { customer: { ...CUSTOMER, id: null }, leadId: "lead-1" }, "/admin/leads/lead-1/send-sms", { to: CUSTOMER.phone, message: "" }],
    ["an on-site contact", { customer: { ...CUSTOMER, id: null }, onSiteVisitId: "visit-1" }, "/admin/communications/sms", { onSiteVisitId: "visit-1", body: "" }],
  ])("sends %s a photo with no words", async (_who, props, path, sent) => {
    open(props);
    await addPhoto();
    send();
    await waitFor(() => expect(bodyOf(path)).toMatchObject({ ...sent, mediaAttachments: [PHOTO] }));
    await waitFor(() => expect(screen.queryByRole("img", { name: "gate.png" })).not.toBeInTheDocument());
  });

  it("keeps the photo after a failed send and after the pop-up is closed and opened", async () => {
    answers["/admin/communications/sms"] = new Error("Not sent");
    const { unmount } = open();
    await addPhoto();
    send();
    expect(await screen.findByText("Not sent")).toBeInTheDocument();
    unmount();
    open();
    expect(await screen.findByRole("img", { name: "gate.png" })).toBeInTheDocument();
  });

  it("puts a contract link in the text and sends the contract id the server settles it by, also after a reopen", async () => {
    answers["/admin/communications/customer-link"] = { url: "https://waves.link/l/c1", line: "Sign here: https://waves.link/l/c1", firstName: "Avery", contract: { id: "contract-1" } };
    const { unmount } = open();
    const sheet = await openLinks();
    fireEvent.click(within(sheet).getByRole("button", { name: "Text Contract signing link" }));
    await waitFor(async () => expect((await box()).value).toContain("https://waves.link/l/c1"));
    expect(bodyOf("/admin/communications/customer-link")).toMatchObject({ kind: "contract", customerId: "cust-a", phone: CUSTOMER.phone });
    unmount();
    open();
    await box();
    send();
    await waitFor(() => expect(bodyOf("/admin/communications/sms")).toMatchObject({ contractId: "contract-1" }));
  });

  it("drops the id once its link is taken out of the text", async () => {
    answers["/admin/communications/customer-link"] = { url: "https://waves.link/l/c1", line: "Sign here: https://waves.link/l/c1", contract: { id: "contract-1" } };
    open();
    fireEvent.click(within(await openLinks()).getByRole("button", { name: "Text Contract signing link" }));
    await waitFor(async () => expect((await box()).value).toContain("waves.link"));
    await type("Never mind");
    send();
    await waitFor(() => expect(bodyOf("/admin/communications/sms").body).toBe("Never mind"));
    expect(bodyOf("/admin/communications/sms")).not.toHaveProperty("contractId");
  });

  it("does not offer an on-site contact customer links, portal links or reviews", async () => {
    open({ customer: { ...CUSTOMER, id: null }, onSiteVisitId: "visit-1" });
    const sheet = await openLinks();
    for (const name of ["Reschedule link", "Pay balance link", "Portal login", "Member self-booking (all services)", "Office review link"]) {
      expect(within(sheet).queryByText(name)).not.toBeInTheDocument();
    }
    fireEvent.click(within(sheet).getByRole("button", { name: "Text Lawn care page" }));
    expect((await box()).value).toBe("Lawn care: wavespestcontrol.com/lawn-care");
  });

  it("offers a technician every customer link while texting them is on, prices too", async () => {
    open({ isAdmin: false });
    const sheet = await openLinks();
    for (const name of ["Reschedule link", "Latest estimate link", "Card request link", "Contract signing link"]) {
      expect(within(sheet).getByRole("button", { name: `Text ${name}` })).toBeInTheDocument();
    }
  });

  it("rewrites the draft, and an on-site contact's rewrite names no phone or customer", async () => {
    answers["/admin/communications/rewrite-sms"] = { body: "We are on our way." };
    open({ customer: { ...CUSTOMER, id: null }, onSiteVisitId: "visit-1" });
    await type("omw");
    fireEvent.click(screen.getByRole("button", { name: "Rewrite message in Waves tone" }));
    await waitFor(async () => expect(await box()).toHaveValue("We are on our way."));
    expect(bodyOf("/admin/communications/rewrite-sms")).toEqual({ body: "omw", onSiteVisitId: "visit-1", lastInboundMessage: "", recentMessages: [] });
  });

  const RECEIVED = { id: "m1", channel: "sms", direction: "inbound", body: "", isRead: true, createdAt: "2026-12-01T14:00:00Z", media: [{ key: "k", url: "https://example.invalid/ants.jpg", fileName: "ants.jpg", contentType: "image/jpeg" }] };

  it("analyzes the customer's photos for the office: the assessment is theirs, and opens", async () => {
    const onClose = vi.fn();
    adminFetch.mockImplementation(async (path) => (path === "/admin/photo-assessments/lawn" ? { id: "a1" } : { ...LIBRARY, comms: [RECEIVED] }));
    open({ onClose });
    await screen.findByRole("img", { name: "ants.jpg" });
    fireEvent.focus(await box());
    fireEvent.click(screen.getByRole("button", { name: "Analyze photos" }));
    fireEvent.click(await screen.findByRole("button", { name: "Run analysis" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(bodyOf("/admin/photo-assessments/lawn")).toEqual({ message_photos: [{ message_id: "m1", key: "k" }], customer_id: "cust-a" });
  });

  it("offers a technician Analyze photos", async () => {
    adminFetch.mockResolvedValue({ comms: [RECEIVED], messages: [RECEIVED] });
    open({ isAdmin: false });
    await screen.findByRole("img", { name: "ants.jpg" });
    fireEvent.focus(await box());
    expect(screen.getByRole("button", { name: "Analyze photos" })).toBeInTheDocument();
  });

  it("shows a received photo as a picture", async () => {
    adminFetch.mockResolvedValue({ comms: [{ id: "m1", channel: "sms", direction: "inbound", body: "", isRead: true, createdAt: "2026-12-01T14:00:00Z", media: [{ key: "k", url: "https://example.invalid/ants.jpg", fileName: "ants.jpg" }] }] });
    open();
    expect(await screen.findByRole("img", { name: "ants.jpg" })).toBeInTheDocument();
  });
});
