// @vitest-environment jsdom
/**
 * Book at the Table (GATE_IN_PERSON_CARD, owner 2026-11-02). The card choice in the
 * booking window: gate off keeps today's checkbox; gate on shows the "Card for Auto Pay"
 * radio group (default "Don't ask"). "Text the link" is today's sendCardOnFileLink;
 * "Show the code" sends no link with the booking and, once it saves, shows the
 * code screen instead of closing (callers close on a non-background report).
 */
import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
vi.mock("../../hooks/useDiscountStacking", () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: false, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: true, known: true })),
}));
vi.mock("qrcode", () => ({ default: { toDataURL: vi.fn(async () => "data:image/png;base64,QR") } }));
vi.mock("../../lib/adminAuth", async (original) => ({ ...(await original()), isAdminLogin: () => true }));
import CreateAppointmentModal from "./CreateAppointmentModal.jsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const json = (body, { ok = true, status = 200 } = {}) => ({ ok, status, json: vi.fn(async () => body) });
const CUSTOMER = { id: "customer-a", firstName: "Pat", lastName: "Example" };

function futureDate(days = 30) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}

function installFetch({ availability, inPersonResult, catalog = null, postReplies = null }) {
  const fetcher = vi.fn((input, options = {}) => {
    const url = String(input);
    if (url.includes("/admin/triage?")) return Promise.resolve(json({ items: [] }));
    if (url.includes("/admin/services?")) {
      if (catalog) {
        const q = (new URL(url, "http://test").searchParams.get("search") || "").toLowerCase();
        return Promise.resolve(json({ services: catalog.filter((c) => c.name.toLowerCase().includes(q)) }));
      }
      return Promise.resolve(json({ services: [{ id: "svc-1", service_key: "pest_control_quarterly", name: "Quarterly Pest Control Service", billing_type: "recurring", frequency: "quarterly", base_price: 100, default_duration_minutes: 30 }] }));
    }
    if (url.endsWith("/admin/schedule") && options.method === "POST") {
      const reply = postReplies ? postReplies.shift() : { id: "appt-1" };
      return Promise.resolve(reply.error ? json({ error: reply.error }, { ok: false, status: 500 }) : json(reply));
    }
    if (url.endsWith("/card-request/in-person")) return Promise.resolve(json(inPersonResult));
    if (url.includes("/properties?context=appointment_address")) return Promise.resolve(json({ properties: [] }));
    if (url.includes("/schedule-estimates")) return Promise.resolve(json({ estimates: [] }));
    if (url.endsWith("/admin/technicians")) return Promise.resolve(json({ technicians: [] }));
    if (url.endsWith("/admin/discounts")) return Promise.resolve(json([]));
    if (url.endsWith("/annual-prepay-availability")) return Promise.resolve(json({ enabled: false }));
    if (url.includes("/card-request-availability")) return Promise.resolve(json(typeof availability === "function" ? availability(url) : availability));
    if (url.endsWith("/admin/dispatch/slot-check")) return Promise.resolve(json({ ok: true, results: [{ conflicts: [] }] }));
    if (url.includes("/admin/schedule/find-time")) return Promise.resolve(json({ gated: true }));
    if (url.endsWith("/admin/schedule/preview") && options.method === "POST") {
      const groups = JSON.parse(options.body || "{}").groups || [];
      return Promise.resolve(json({ regime: true, results: groups.map((g) => ({ key: g.key })) }));
    }
    if (url.endsWith("/admin/payers")) return Promise.resolve(json({ payers: [{ id: 7, display_name: "Oak Management", ap_email: "ap@oak.example" }] }));
    throw new Error(`Unhandled fetch in test: ${url}`);
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

const handlers = () => ({ onClose: vi.fn(), onCreated: vi.fn(), onChange: vi.fn() });

async function mountWithService(h) {
  render(
    <MemoryRouter>
      <CreateAppointmentModal
        defaultCustomer={CUSTOMER}
        defaultDate={futureDate()}
        defaultWindowStart="09:00"
        {...h}
      />
    </MemoryRouter>,
  );
  fireEvent.change(screen.getByLabelText("Search services"), { target: { value: "Quarterly" } });
  fireEvent.click(await screen.findByRole("button", { name: /Quarterly Pest Control Service/ }));
}

const schedulePosts = (fetcher) => fetcher.mock.calls.filter(([u, o]) => String(u).endsWith("/admin/schedule") && o?.method === "POST");

async function submit() {
  const button = screen.getByRole("button", { name: "Schedule appointment" });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
}

describe("card choice in the booking window", () => {
  it("inPerson absent: today's checkbox and its copy, no choice group", async () => {
    installFetch({ availability: { enabled: true } });
    await mountWithService(handlers());
    expect(await screen.findByLabelText("Text card link")).toBeInTheDocument();
    expect(screen.queryByText("Card for Auto Pay")).toBeNull();
    expect(screen.queryByRole("switch", { name: "Show the code" })).toBeNull();
  });

  it("lane dark: no card control at all", async () => {
    const fetcher = installFetch({ availability: { enabled: false } });
    await mountWithService(handlers());
    await waitFor(() => expect(fetcher.mock.calls.some(([u]) => String(u).includes("/card-request-availability"))).toBe(true));
    expect(screen.queryByText("Text card link")).toBeNull();
    expect(screen.queryByRole("switch", { name: "Show the code" })).toBeNull();
  });

  it("inPerson true: two switches, both off until staff pick one, and never both on", async () => {
    installFetch({ availability: { enabled: true, inPerson: true } });
    await mountWithService(handlers());
    expect(await screen.findByText("Card for Auto Pay")).toBeInTheDocument();
    const text = () => screen.getByRole("switch", { name: "Text the link" });
    const code = () => screen.getByRole("switch", { name: "Show the code" });
    expect(text()).not.toBeChecked();
    expect(code()).not.toBeChecked();
    fireEvent.click(text());
    expect(text()).toBeChecked();
    fireEvent.click(code());
    expect(code()).toBeChecked();
    expect(text()).not.toBeChecked();
    fireEvent.click(code());
    expect(code()).not.toBeChecked();
    expect(text()).not.toBeChecked();
    expect(screen.queryByText("Text card link")).toBeNull();
  });

  it("a new customer with no card: Text the link is on, one of the two always stays on, and the booking carries the link", async () => {
    const fetcher = installFetch({ availability: (url) => ({ enabled: true, inPerson: true, ...(url.includes("customerId=customer-a") ? { cardRequired: true } : {}) }) });
    await mountWithService(handlers());
    await waitFor(() => expect(screen.getByRole("switch", { name: "Text the link" })).toBeChecked());
    fireEvent.click(screen.getByRole("switch", { name: "Text the link" }));
    expect(screen.getByRole("switch", { name: "Show the code" })).toBeChecked();
    fireEvent.click(screen.getByRole("switch", { name: "Show the code" }));
    expect(screen.getByRole("switch", { name: "Text the link" })).toBeChecked();
    await submit();
    await waitFor(() => expect(schedulePosts(fetcher)).toHaveLength(1));
    expect(JSON.parse(schedulePosts(fetcher)[0][1].body).sendCardOnFileLink).toBe(true);
  });

  it("someone else pays: no card ask even for a new customer, and the booking carries the payer", async () => {
    const fetcher = installFetch({ availability: { enabled: true, inPerson: true, cardRequired: true } });
    await mountWithService(handlers());
    expect(await screen.findByText("Card for Auto Pay")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Who pays?"), { target: { value: "new" } });
    expect(screen.queryByText("Card for Auto Pay")).toBeNull();
    expect(screen.getByRole("button", { name: "Schedule appointment" })).toBeDisabled();
    await screen.findByRole("option", { name: "Oak Management" });
    fireEvent.change(screen.getByLabelText("Who pays?"), { target: { value: "7" } });
    await submit();
    await waitFor(() => expect(schedulePosts(fetcher)).toHaveLength(1));
    const body = JSON.parse(schedulePosts(fetcher)[0][1].body);
    expect(body).toMatchObject({ payerId: 7, sendConfirmationSms: true });
    expect(body).not.toHaveProperty("sendCardOnFileLink");
  });

  it("Save waits for the answer about this customer, then the booking carries the link", async () => {
    let answer;
    const fetcher = installFetch({ availability: () => new Promise((resolve) => { answer = resolve; }) });
    await mountWithService(handlers());
    const button = screen.getByRole("button", { name: "Schedule appointment" });
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    await new Promise((resolve) => { setTimeout(resolve, 600); });
    expect(button).toBeDisabled();
    answer({ enabled: true, cardRequired: true });
    await submit();
    await waitFor(() => expect(schedulePosts(fetcher)).toHaveLength(1));
    expect(JSON.parse(schedulePosts(fetcher)[0][1].body).sendCardOnFileLink).toBe(true);
  });

  it("a read that fails locks no card ask, and the booking goes once the office says who pays", async () => {
    const fetcher = installFetch({ availability: () => Promise.reject(new Error("down")) });
    await mountWithService(handlers());
    await waitFor(() => expect(screen.getByLabelText("Who pays?")).toHaveValue(""));
    fireEvent.change(screen.getByLabelText("Who pays?"), { target: { value: "customer" } });
    await submit();
    await waitFor(() => expect(schedulePosts(fetcher)).toHaveLength(1));
    const body = JSON.parse(schedulePosts(fetcher)[0][1].body);
    expect(body).not.toHaveProperty("sendCardOnFileLink");
    expect(body.selfPayOverride).toBe(true);
  });

  it("a new customer who saves it by the code is not also texted the link", async () => {
    const fetcher = installFetch({ availability: { enabled: true, inPerson: true, cardRequired: true }, inPersonResult: { requested: true, action: "link_created", secureUrl: "https://portal.test/secure/tok" } });
    await mountWithService(handlers());
    fireEvent.click(await screen.findByRole("switch", { name: "Show the code" }));
    await submit();
    await waitFor(() => expect(schedulePosts(fetcher)).toHaveLength(1));
    const body = JSON.parse(schedulePosts(fetcher)[0][1].body);
    expect(body.collectCardInPerson).toBe(true);
    expect(body).not.toHaveProperty("sendCardOnFileLink");
  });

  it("a new customer without the in-person step: the box is ticked and cannot be unticked", async () => {
    const fetcher = installFetch({ availability: { enabled: true, cardRequired: true } });
    await mountWithService(handlers());
    const box = await screen.findByLabelText("Text card link");
    await waitFor(() => expect(box).toBeChecked());
    expect(box).toBeDisabled();
    await submit();
    await waitFor(() => expect(schedulePosts(fetcher)).toHaveLength(1));
    expect(JSON.parse(schedulePosts(fetcher)[0][1].body).sendCardOnFileLink).toBe(true);
  });

  it("Text the link rides sendCardOnFileLink; Don't ask does not", async () => {
    const fetcher = installFetch({ availability: { enabled: true, inPerson: true } });
    const h = handlers();
    await mountWithService(h);
    fireEvent.click(await screen.findByRole("switch", { name: /Text the link/ }));
    expect(screen.getByRole("switch", { name: /Text the link/ })).toBeChecked();
    await submit();
    await waitFor(() => expect(schedulePosts(fetcher)).toHaveLength(1));
    expect(JSON.parse(schedulePosts(fetcher)[0][1].body).sendCardOnFileLink).toBe(true);
    expect(fetcher.mock.calls.some(([u]) => String(u).endsWith("/card-request/in-person"))).toBe(false);
  });

  it("default (Don't ask) sends no card link and shows no sheet", async () => {
    const fetcher = installFetch({ availability: { enabled: true, inPerson: true } });
    const h = handlers();
    await mountWithService(h);
    await screen.findByText("Card for Auto Pay");
    await submit();
    await waitFor(() => expect(schedulePosts(fetcher)).toHaveLength(1));
    expect(JSON.parse(schedulePosts(fetcher)[0][1].body)).not.toHaveProperty("sendCardOnFileLink");
    expect(fetcher.mock.calls.some(([u]) => String(u).endsWith("/card-request/in-person"))).toBe(false);
    expect(screen.queryByText("Scan to save a card")).toBeNull();
  });

  it("Show the code: no link in the booking, then the code screen stays open and the callers hear a background save", async () => {
    const fetcher = installFetch({
      availability: { enabled: true, inPerson: true },
      inPersonResult: { requested: true, action: "link_created", reason: "created", canText: true, requestId: "req-1", secureUrl: "https://portal.example.test/secure/tok123" },
    });
    const h = handlers();
    await mountWithService(h);
    fireEvent.click(await screen.findByRole("switch", { name: /Show the code/ }));
    await submit();
    await waitFor(() => expect(schedulePosts(fetcher)).toHaveLength(1));
    expect(JSON.parse(schedulePosts(fetcher)[0][1].body)).not.toHaveProperty("sendCardOnFileLink");

    expect(await screen.findByText("Scan to save a card")).toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledWith(expect.stringContaining("/admin/schedule/appt-1/card-request/in-person"), expect.objectContaining({ method: "POST" }));

    // Callers close on a non-background report: both reports say background, so they stay mounted.
    expect(h.onCreated).toHaveBeenCalledWith({ id: "appt-1", scheduledDate: expect.any(String) }, { background: true });
    expect(h.onChange).toHaveBeenCalledWith({ id: "appt-1", scheduledDate: expect.any(String) }, { background: true });
    for (const [, outcome] of [...h.onCreated.mock.calls, ...h.onChange.mock.calls]) expect(outcome?.background).toBe(true);
    expect(h.onClose).not.toHaveBeenCalled();

    // The X closes through the caller's own onClose.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("picking a payer turns prepayment off and holds it off, so no booking is refused half saved", async () => {
    const catalog = [{ id: "svc-q", service_key: "pest_control_quarterly", name: "Quarterly Pest Control Service", billing_type: "recurring", frequency: "quarterly", base_price: 100, default_duration_minutes: 45, category: "pest" }];
    const fetcher = installFetch({ availability: { enabled: true }, catalog });
    render(
      <MemoryRouter>
        <CreateAppointmentModal defaultCustomer={CUSTOMER} defaultDate={futureDate()} defaultWindowStart="09:00" {...handlers()} />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText("Search services"), { target: { value: "Quarterly" } });
    fireEvent.click(await screen.findByRole("button", { name: /Quarterly Pest Control Service/ }));
    fireEvent.change(await screen.findByPlaceholderText("Ongoing"), { target: { value: "2" } });
    const prepay = () => screen.getByRole("switch", { name: /Collect prepayment/ });
    fireEvent.click(prepay());
    expect(prepay()).toBeChecked();
    await screen.findByRole("option", { name: "Oak Management" });
    fireEvent.change(screen.getByLabelText("Who pays?"), { target: { value: "7" } });
    expect(prepay()).not.toBeChecked();
    expect(prepay()).toBeDisabled();
    await submit();
    await waitFor(() => expect(schedulePosts(fetcher)).toHaveLength(1));
    const body = JSON.parse(schedulePosts(fetcher)[0][1].body);
    expect(body.payerId).toBe(7);
    expect(body).not.toHaveProperty("prepaid");
  });

  it("partial save then retry: the screen is for the FIRST group's visit", async () => {
    const catalog = [
      { id: "svc-q", service_key: "pest_control_quarterly", name: "Quarterly Pest Control Service", billing_type: "recurring", frequency: "quarterly", base_price: 100, default_duration_minutes: 30 },
      { id: "svc-m", service_key: "mosquito_seasonal", name: "Seasonal Mosquito Control Service", billing_type: "recurring", frequency: "seasonal_feb_oct", visits_per_year: 9, base_price: 80, default_duration_minutes: 30 },
    ];
    const fetcher = installFetch({
      availability: { enabled: true, inPerson: true },
      inPersonResult: { requested: true, action: "link_created", reason: "created", canText: true, requestId: "req-1", secureUrl: "https://portal.example.test/secure/tok123" },
      catalog,
      postReplies: [{ id: "appt-g1" }, { error: "Group two failed" }, { id: "appt-g2" }],
    });
    vi.spyOn(window, "alert").mockImplementation(() => {});
    const h = handlers();
    render(
      <MemoryRouter>
        <CreateAppointmentModal defaultCustomer={CUSTOMER} defaultDate={futureDate()} defaultWindowStart="09:00" {...h} />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText("Search services"), { target: { value: "Quarterly" } });
    fireEvent.click(await screen.findByRole("button", { name: /Quarterly Pest Control Service/ }));
    fireEvent.click(screen.getByRole("button", { name: '+ Service' }));
    fireEvent.change(screen.getByLabelText("Search to add service"), { target: { value: "Mosquito" } });
    fireEvent.click(await screen.findByRole("button", { name: /Seasonal Mosquito Control Service/ }));
    fireEvent.click(await screen.findByRole("switch", { name: /Show the code/ }));

    await submit();
    await waitFor(() => expect(schedulePosts(fetcher)).toHaveLength(2));
    expect(screen.queryByText("Scan to save a card")).toBeNull();
    expect(screen.getByLabelText("Who pays?")).toBeDisabled(); // half is booked: the rest bills the same

    await submit();
    expect(await screen.findByText("Scan to save a card")).toBeInTheDocument();
    expect(schedulePosts(fetcher)).toHaveLength(3);
    // Group 1's visit, never the retry's group 2.
    expect(fetcher).toHaveBeenCalledWith(expect.stringContaining("/admin/schedule/appt-g1/card-request/in-person"), expect.objectContaining({ method: "POST" }));
    expect(fetcher.mock.calls.some(([u]) => String(u).includes("appt-g2/card-request"))).toBe(false);
    expect(h.onChange).toHaveBeenCalledWith({ id: "appt-g1", scheduledDate: expect.any(String) }, { background: true });
  });
});
