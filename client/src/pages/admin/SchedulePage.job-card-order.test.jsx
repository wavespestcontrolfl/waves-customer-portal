// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StockOrdersProvider } from "../../components/schedule/StockOrders";
import { JobCardOrderButton } from "./SchedulePage";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const D = { text: "#000", muted: "#666", heading: "#000" };
const order = { quantity: 2, unit: "gal", packSize: "1 gal", lastPrice: 41.5 };

function renderButton() {
  return render(<JobCardOrderButton productId="p1" name="Synthetic Product" order={order} D={D} />);
}

describe("job card order button", () => {
  // Owner 2026-10-03: the order button (a restock REQUEST, now "Order") stays on the technician's
  // job card; the route is on the technician allow-list.
  it.each(["admin", "technician"])("is offered to a %s", (role) => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role }));
    renderButton();
    expect(screen.getByRole("button")).toBeInTheDocument();
  });

  // The server accepts a technician's request only from one of their own
  // visits (codex #5733 r2): the button names the job card's visit.
  it("sends the job card's visit with the request", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    localStorage.setItem("waves_admin_token", "fixture-only");
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ success: true, existing: false }) }));
    vi.stubGlobal("fetch", fetchMock);
    render(<JobCardOrderButton productId="p1" name="Synthetic Product" order={order} serviceId="visit-123" D={D} />);
    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, options] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/admin/inventory/waveguard-forecast/p1/restock-request");
    expect(JSON.parse(options.body)).toMatchObject({ scheduledServiceId: "visit-123", requestedQuantity: 2 });
    // The tap orders nothing, so the button never says "Ordered".
    expect(await screen.findByRole("button", { name: "On the list" })).toBeDisabled();
  });

  it("puts a product that is not low in the technician's own cart with one tap", async () => {
    localStorage.setItem("waves_admin_token", "fixture-only");
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ restockRequest: { id: "r1", status: "open", source: "tech_cart", requestedQuantity: 1, unit: "lb", createdAt: "2026-12-26T12:00:01Z" } }) }));
    vi.stubGlobal("fetch", fetchMock);
    const cartOrder = { orderSize: { key: "pack", label: "1 lb bag", unit: "lb", amountPerUnit: 1 }, onList: null, request: null, cart: true };
    render(<StockOrdersProvider isAdmin={false}>
      <JobCardOrderButton productId="p1" name="DiPel PRO DF" order={{ ...order, cart: { productId: "p1", name: "DiPel PRO DF", ordersReadAt: "2026-12-26T12:00:00Z", order: cartOrder } }} serviceId="visit-123" D={D} />
    </StockOrdersProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Order DiPel PRO DF" }));
    await waitFor(() => expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/admin/inventory/tech-cart/lines"));
  });
});
