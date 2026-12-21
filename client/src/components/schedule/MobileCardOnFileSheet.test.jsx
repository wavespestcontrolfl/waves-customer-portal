// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import MobileCardOnFileSheet from "./MobileCardOnFileSheet";
import { UiSurface } from "../ui";

const cards = [
  { id: "pm-1", method_type: "card", brand: "visa", last_four: "1111" },
  { id: "pm-2", method_type: "card", brand: "mastercard", last_four: "2222" },
];

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return Promise.resolve({ ok, status, json: async () => body });
}

describe.each(["legacy", "comfortable"])(
  "MobileCardOnFileSheet (%s)",
  (density) => {
    beforeEach(() => {
      vi.stubGlobal("localStorage", { getItem: vi.fn(() => "test-token") });
      vi.stubGlobal("fetch", vi.fn());
    });

    afterEach(() => {
      cleanup();
      vi.unstubAllGlobals();
    });

    const QUOTE = { base: 100, surcharge: 3, total: 103 };

    async function renderLoaded() {
      fetch.mockReturnValueOnce(jsonResponse({ cards }));
      render(
        <UiSurface density={density}>
          <MobileCardOnFileSheet
            presentation={density === "comfortable" ? "admin" : "legacy"}
            desktopVisible
            invoiceId="inv-1"
            customerId="cust-1"
            customerName="Test Customer"
          />
        </UiSurface>,
      );
      await screen.findByText("Visa 1111");
    }

    // ADMIN-BUG-R47 fix: every charge tap now quotes first
    // (/charge-card-quote) before posting /charge-card, so each scenario
    // below queues a quote response ahead of the charge response it's
    // actually testing.
    function queueQuoteThenCharge(chargeBody, chargeOpts) {
      fetch.mockReturnValueOnce(jsonResponse({ quote: QUOTE }));
      fetch.mockReturnValueOnce(jsonResponse(chargeBody, chargeOpts));
    }

    it.each([
      [{ orphan: true, error: "Charge succeeded. DO NOT charge again." }],
      [
        {
          ambiguous: true,
          error: "Charge may have succeeded. DO NOT charge again.",
        },
      ],
      [
        {
          in_progress: true,
          error: "Charge is already in progress. DO NOT charge again.",
        },
      ],
    ])(
      "locks every charge action after a terminal charge response",
      async (body) => {
        await renderLoaded();
        queueQuoteThenCharge(body, { ok: false, status: 409 });

        fireEvent.click(
          screen.getAllByRole("button", { name: /^Charge(?: |$)/ })[0],
        );

        expect(await screen.findByRole("alert")).toHaveTextContent(body.error);
        await waitFor(() => {
          const blocked = screen.getAllByRole("button", {
            name: /^Do not retry/,
          });
          expect(blocked).toHaveLength(2);
          blocked.forEach((button) => expect(button).toBeDisabled());
        });
        // cards load + quote + charge
        expect(fetch).toHaveBeenCalledTimes(3);
        const chargeCall = fetch.mock.calls.find(([url]) =>
          String(url).endsWith("/charge-card"),
        );
        expect(JSON.parse(chargeCall[1].body)).toEqual({
          paymentMethodId: "pm-1",
          expectedTotal: QUOTE.total,
        });
      },
    );

    it("re-enables charge after a deterministic decline", async () => {
      await renderLoaded();
      queueQuoteThenCharge(
        { error: "Card declined" },
        { ok: false, status: 400 },
      );

      fireEvent.click(
        screen.getAllByRole("button", { name: /^Charge(?: |$)/ })[0],
      );

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Card declined",
      );
      await waitFor(() => {
        screen
          .getAllByRole("button", { name: /^Charge(?: |$)/ })
          .forEach((button) => expect(button).toBeEnabled());
      });
    });

    it("shows the quoted card-fee total and binds it as expectedTotal on a successful charge", async () => {
      await renderLoaded();
      queueQuoteThenCharge({ success: true, status: "paid" }, {});

      fireEvent.click(
        screen.getAllByRole("button", { name: /^Charge(?: |$)/ })[0],
      );

      await waitFor(() => {
        expect(
          fetch.mock.calls.some(([url]) =>
            String(url).includes("/charge-card-quote"),
          ),
        ).toBe(true);
      });
      // The exact amount that will move — base + card fee = total — is
      // shown before/while the charge is in flight, not just on a receipt
      // after the fact.
      expect(document.body.textContent).toMatch(/\$100\.00.*\$3\.00.*\$103\.00/);
      // Codex round-2 P2: the quote line used to be `truncate` in the
      // legacy sheet, so on a narrow screen the TOTAL — the last part of
      // the string — was the part that got ellipsized. A textContent
      // check alone can't see that (jsdom doesn't apply CSS overflow), so
      // assert the class directly: the element holding the total must not
      // truncate.
      const quoteEl = screen.getByText(/\$103\.00/);
      expect(quoteEl.className).not.toMatch(/\btruncate\b/);
    });

    it.each([
      ["no quote at all", {}],
      ["total: null", { quote: { base: 100, surcharge: 3, total: null } }],
      ["total: empty string", { quote: { base: 100, surcharge: 3, total: "" } }],
      ["total: numeric string", { quote: { base: 100, surcharge: 3, total: "103" } }],
    ])("refuses to charge when the quote comes back without a numeric total (%s) — nothing is posted to /charge-card", async (_label, quoteBody) => {
      await renderLoaded();
      // A 200 quote with no usable total. Only ONE response is queued: if
      // the sheet wrongly proceeded, the charge fetch would get undefined
      // and the assertion on fetch calls below catches it. null / "" are
      // the Number()-coercion hole (Number(null) === 0) the strict typeof
      // check closes; the server skips its changed-amount guard on a null
      // expectedTotal.
      fetch.mockReturnValueOnce(jsonResponse(quoteBody));

      fireEvent.click(
        screen.getAllByRole("button", { name: /^Charge(?: |$)/ })[0],
      );

      await screen.findByText(/Could not price this charge/);
      expect(
        fetch.mock.calls.some(([url]) => String(url).includes("/charge-card") && !String(url).includes("/charge-card-quote")),
      ).toBe(false);
      // Not a terminal failure — the operator can retry once pricing works.
      await waitFor(() => {
        screen
          .getAllByRole("button", { name: /^Charge(?: |$)/ })
          .forEach((button) => expect(button).toBeEnabled());
      });
    });

    it("still charges successfully under React.StrictMode's dev double-invoked mount/cleanup", async () => {
      // StrictMode mounts, cleans up (setting abortedRef true via the
      // effect's cleanup), then mounts again for the SAME instance — the
      // effect's setup must reset the ref, or every charge on this
      // genuinely-live second mount silently aborts right after quoting.
      // The card-load effect itself runs twice under StrictMode too, so
      // the cards response must be reusable, not a one-shot mock.
      fetch.mockImplementation((url) =>
        String(url).includes("/cards") ? jsonResponse({ cards }) : jsonResponse({}),
      );
      render(
        <React.StrictMode>
          <UiSurface density={density}>
            <MobileCardOnFileSheet
              presentation={density === "comfortable" ? "admin" : "legacy"}
              desktopVisible
              invoiceId="inv-1"
              customerId="cust-1"
              customerName="Test Customer"
            />
          </UiSurface>
        </React.StrictMode>,
      );
      await screen.findByText("Visa 1111");
      queueQuoteThenCharge({ success: true, status: "paid" }, {});

      fireEvent.click(
        screen.getAllByRole("button", { name: /^Charge(?: |$)/ })[0],
      );

      await waitFor(() => {
        expect(
          fetch.mock.calls.some(([u]) => String(u).endsWith("/charge-card")),
        ).toBe(true);
      });
    });

    it("still notifies the parent when the sheet unmounts while the charge POST is in flight (money moved)", async () => {
      let resolveCharge;
      const chargePromise = new Promise((resolve) => {
        resolveCharge = resolve;
      });
      const onChargeSuccess = vi.fn();
      fetch.mockImplementation((url) => {
        const u = String(url);
        if (u.includes("/cards")) return jsonResponse({ cards });
        if (u.includes("/charge-card-quote")) return jsonResponse({ quote: QUOTE });
        return chargePromise;
      });
      const { unmount } = render(
        <UiSurface density={density}>
          <MobileCardOnFileSheet
            presentation={density === "comfortable" ? "admin" : "legacy"}
            desktopVisible
            invoiceId="inv-1"
            customerId="cust-1"
            customerName="Test Customer"
            onChargeSuccess={onChargeSuccess}
          />
        </UiSurface>,
      );
      await screen.findByText("Visa 1111");
      fireEvent.click(
        screen.getAllByRole("button", { name: /^Charge(?: |$)/ })[0],
      );
      await waitFor(() => {
        expect(
          fetch.mock.calls.some(([u]) => String(u).endsWith("/charge-card")),
        ).toBe(true);
      });

      // Sheet removed while /charge-card is in flight — the charge still
      // completes upstream, so the parent must still be told.
      unmount();
      resolveCharge(jsonResponse({ success: true, status: "paid", payment: { id: "pay-1" } }));
      await new Promise((r) => setTimeout(r, 30));

      expect(onChargeSuccess).toHaveBeenCalledTimes(1);
      expect(onChargeSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, status: "paid" }),
      );
    });

    it("never posts /charge-card if the sheet unmounts while the quote is still in flight", async () => {
      let resolveQuote;
      const quotePromise = new Promise((resolve) => {
        resolveQuote = resolve;
      });
      fetch.mockReturnValueOnce(jsonResponse({ cards }));
      fetch.mockImplementation((url) => {
        const u = String(url);
        if (u.includes("/cards")) return jsonResponse({ cards });
        if (u.includes("/charge-card-quote")) return quotePromise;
        return jsonResponse({ success: true, status: "paid" });
      });
      const { unmount } = render(
        <UiSurface density={density}>
          <MobileCardOnFileSheet
            presentation={density === "comfortable" ? "admin" : "legacy"}
            desktopVisible
            invoiceId="inv-1"
            customerId="cust-1"
            customerName="Test Customer"
          />
        </UiSurface>,
      );
      await screen.findByText("Visa 1111");
      fireEvent.click(
        screen.getAllByRole("button", { name: /^Charge(?: |$)/ })[0],
      );
      await waitFor(() => {
        expect(
          fetch.mock.calls.some(([u]) =>
            String(u).includes("/charge-card-quote"),
          ),
        ).toBe(true);
      });

      // Sheet is removed (Back, or any other unmount) BEFORE the quote
      // resolves — the pending fetch resolves only afterward.
      unmount();
      resolveQuote(jsonResponse({ quote: QUOTE }));
      // Let the already-in-flight promise chain settle.
      await new Promise((r) => setTimeout(r, 30));

      expect(
        fetch.mock.calls.some(([u]) => String(u).endsWith("/charge-card")),
      ).toBe(false);
    });
  },
);

describe("saved-card presentation scope", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });
  it("keeps the touch sheet and Back inside a comfortable parent without admin opt-in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponse({ cards })),
    );
    vi.stubGlobal("localStorage", { getItem: () => "test-token" });
    render(
      <UiSurface density="comfortable">
        <MobileCardOnFileSheet
          desktopVisible
          customerId="cust-1"
          invoiceId="inv-1"
        />
      </UiSurface>,
    );
    await screen.findByText("Visa 1111");
    const sheet = screen.getByRole("dialog", { name: "Charge card on file" });
    expect(sheet).toHaveClass("visit-sheet-page");
    expect(sheet).toHaveAttribute("data-ui-density", "touch");
    expect(screen.getByRole("button", { name: "Back" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });
  it("shows a failed card read and retries without charging", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockReturnValueOnce(
          jsonResponse(
            { error: "Read unavailable" },
            { ok: false, status: 503 },
          ),
        )
        .mockReturnValueOnce(jsonResponse({ cards })),
    );
    vi.stubGlobal("localStorage", { getItem: () => "test-token" });
    render(
      <UiSurface density="comfortable">
        <MobileCardOnFileSheet
          presentation="admin"
          desktopVisible
          customerId="cust-1"
          invoiceId="inv-1"
        />
      </UiSurface>,
    );
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
    await screen.findByText("Visa 1111");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(
      fetch.mock.calls.every(([url]) =>
        url.endsWith("/customers/cust-1/cards"),
      ),
    ).toBe(true);
  });
});

// Owner 2026-11-04 (technician visibility audit D4 A): card only at the visit.
// A technician's list shows saved cards only; an admin still sees bank accounts.
describe("MobileCardOnFileSheet saved methods by role", () => {
  const methods = [
    { id: "pm-1", method_type: "card", brand: "visa", last_four: "1111" },
    { id: "pm-9", method_type: "ach", bank_name: "Test Bank", last_four: "9999" },
  ];

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function renderFor(role) {
    vi.stubGlobal("localStorage", {
      getItem: vi.fn((key) => (key === "waves_admin_user" ? JSON.stringify({ id: "u1", role }) : "test-token")),
    });
    vi.stubGlobal("fetch", vi.fn(() => jsonResponse({ cards: methods })));
    render(
      <MobileCardOnFileSheet
        desktopVisible
        invoiceId="inv-1"
        customerId="cust-1"
        customerName="Test Customer"
      />,
    );
  }

  it("a technician sees the saved card and not the bank account", async () => {
    renderFor("technician");
    await screen.findByText("Visa 1111");
    expect(screen.queryByText("Test Bank 9999")).not.toBeInTheDocument();
  });

  it("an admin still sees the bank account", async () => {
    renderFor("admin");
    await screen.findByText("Visa 1111");
    expect(screen.getByText("Test Bank 9999")).toBeInTheDocument();
  });
});
