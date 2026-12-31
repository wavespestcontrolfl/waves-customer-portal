// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscountsSection } from "./DiscountsTabs";
import useOpenService from "./service-library/useOpenService";

// The page's part: the open discount lives in the link, and a save locks the screen.
function Screen() {
  const opened = useOpenService("discount");
  const [saving, setSaving] = React.useState(false);
  return <DiscountsSection opened={opened} saving={saving} setSaving={setSaving} onNotice={() => {}} />;
}
const renderScreen = () =>
  render(
    <MemoryRouter initialEntries={["/admin/service-library?tab=discounts"]}>
      <Screen />
    </MemoryRouter>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubDiscounts(rows) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, options) => ({
      ok: true,
      json: async () => (options?.method === "PUT" ? { id: rows[0].id } : rows),
    })),
  );
}

async function openEdit() {
  fireEvent.click(await screen.findByRole("button", { name: /^Summer/ }));
  return screen.findByRole("textbox", { name: "Code" });
}

async function savedPut() {
  await waitFor(() =>
    expect(fetch.mock.calls.some(([, o]) => o?.method === "PUT")).toBe(true),
  );
  const [url, options] = fetch.mock.calls.find(([, o]) => o?.method === "PUT");
  return { url, body: JSON.parse(options.body) };
}

describe("DiscountsSection promo code", () => {
  it("sends promo_code null when Promo code is switched off, and brings the saved code back when switched on", async () => {
    stubDiscounts([
      { id: 7, discount_key: "summer", name: "Summer", discount_type: "percentage", amount: 10, promo_code: "SUMMER25", is_active: true },
    ]);
    renderScreen();
    const code = await openEdit();
    expect(code).toHaveValue("SUMMER25");
    const promo = screen.getByRole("switch", { name: "Promo code" });
    fireEvent.click(promo);
    expect(screen.queryByRole("textbox", { name: "Code" })).not.toBeInTheDocument();
    fireEvent.click(promo);
    expect(screen.getByRole("textbox", { name: "Code" })).toHaveValue("SUMMER25");
    fireEvent.click(promo);
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    const { url, body } = await savedPut();
    expect(url).toBe("/api/admin/discounts/7");
    expect(body).toHaveProperty("promo_code", null);
  });

  it("does not save while Promo code is on without a code", async () => {
    stubDiscounts([
      { id: 7, discount_key: "summer", name: "Summer", discount_type: "percentage", amount: 10, promo_code: "SUMMER25", is_active: true },
    ]);
    renderScreen();
    fireEvent.change(await openEdit(), { target: { value: " " } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("type the promo code, or switch Promo code off");
    expect(fetch.mock.calls.some(([, options]) => options?.method === "PUT")).toBe(false);
  });

  it("opens Advanced for a discount with a limit in it, and keeps it folded for one without", async () => {
    const plain = { id: 7, discount_key: "summer", name: "Summer", discount_type: "percentage", amount: 10, promo_code: "SUMMER25", is_active: true };
    for (const [row, open] of [[plain, false], [{ ...plain, min_subtotal: "200.00" }, true]]) {
      stubDiscounts([row]);
      renderScreen();
      await openEdit();
      expect(screen.getByText("Advanced").closest("details").open).toBe(open);
      cleanup();
    }
  });

  it("leaves a kept code out of the save", async () => {
    stubDiscounts([
      { id: 7, discount_key: "summer", name: "Summer", discount_type: "percentage", amount: 10, promo_code: "SUMMER25", is_active: true },
    ]);
    renderScreen();
    await openEdit();
    expect(screen.getByRole("button", { name: "Update" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Summer sale" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    expect((await savedPut()).body).toEqual({ name: "Summer sale" });
  });
});
