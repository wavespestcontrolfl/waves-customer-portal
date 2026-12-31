// @vitest-environment jsdom
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import InsertLinkSheet, { buildLinkGroups } from "./InsertLinkSheet";
import PartnerHeadsUpBar from "./PartnerHeadsUpBar";
import ReferralPartnersCard from "./ReferralPartnersCard";
import { appendStaticLinkClause, staticLinkPresent, libraryLinkClause } from "../../lib/composerLinks";

afterEach(cleanup);

vi.mock("../../utils/admin-fetch", () => ({
  adminFetch: vi.fn(),
}));
import { adminFetch } from "../../utils/admin-fetch";

const SAMPLE_PARTNER_ROW = {
  id: 1,
  partnerId: 1,
  key: "partner:1",
  name: "Suncoast Mowing Test (Alex)",
  businessName: "Suncoast Mowing Test",
  contactName: "Alex",
  trade: "Lawn Mowing",
  phone: "(941) 555-0142",
  phoneE164: "+19415550142",
  url: "",
  googleProfileUrl: null,
  websiteUrl: null,
  serviceArea: "Bradenton",
  notifySmsEnabled: true,
  category: "partners",
  source: "partner",
  clause: "For lawn mowing, try Alex at Suncoast Mowing Test, (941) 555-0142. Independent pro, not guaranteed by Waves; we trade referrals for no fee.",
  headsUpPreview: "Waves just shared your lawn mowing contact info with a homeowner who asked. They may reach out directly. Reply STOP to stop.",
  keywords: "Suncoast Mowing Test Alex Lawn Mowing (941) 555-0142 Bradenton referral partner",
};

describe("Referral Partners in Quick Links", () => {
  beforeEach(() => {
    adminFetch.mockReset();
  });

  it("groups referral partners under 'Referral partners', searches by trade, and picks cleanly", () => {
    const groups = buildLinkGroups([SAMPLE_PARTNER_ROW], "mowing", "all");
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe("partners");

    const onPick = vi.fn();
    render(<InsertLinkSheet open onClose={() => {}} links={[SAMPLE_PARTNER_ROW]} onPick={onPick} />);
    expect(screen.getAllByText("Referral partners").length).toBeGreaterThan(0);
    expect(screen.getByText("Suncoast Mowing Test (Alex)")).toBeInTheDocument();
    expect(screen.getByText("Lawn Mowing")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Suncoast Mowing Test/i }));
    expect(onPick).toHaveBeenCalledWith(SAMPLE_PARTNER_ROW);
  });

  it("deduplicates phone-only partner inserts and returns the complete clause without trailing colon", () => {
    const clause = libraryLinkClause(SAMPLE_PARTNER_ROW);
    expect(clause).toBe(SAMPLE_PARTNER_ROW.clause);
    expect(clause.endsWith(": ")).toBe(false);
    expect(staticLinkPresent("", SAMPLE_PARTNER_ROW)).toBe(false);
    expect(staticLinkPresent(clause, SAMPLE_PARTNER_ROW)).toBe(true);
    const once = appendStaticLinkClause("", {
      url: SAMPLE_PARTNER_ROW.url,
      clause,
      category: SAMPLE_PARTNER_ROW.category,
      phone: SAMPLE_PARTNER_ROW.phone,
    });
    const twice = appendStaticLinkClause(once, {
      url: SAMPLE_PARTNER_ROW.url,
      clause,
      category: SAMPLE_PARTNER_ROW.category,
      phone: SAMPLE_PARTNER_ROW.phone,
    });
    expect(twice).toBe(once);
  });

  it("PartnerHeadsUpBar shows Copy fallback when gate is off and only sends POST /notify when gate + opt-in are on", async () => {
    const { rerender } = render(
      <PartnerHeadsUpBar partner={SAMPLE_PARTNER_ROW} canSendSms={false} onDismiss={() => {}} />,
    );
    expect(screen.getByRole("button", { name: /Copy heads-up text/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Send heads-up text/i })).not.toBeInTheDocument();

    adminFetch.mockResolvedValueOnce({ ok: true, sent: true });
    rerender(<PartnerHeadsUpBar partner={{ ...SAMPLE_PARTNER_ROW, referralNonce: "SM-cust-ref-1" }} canSendSms onDismiss={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /Send heads-up text/i }));

    await waitFor(() => {
      expect(adminFetch).toHaveBeenCalledWith(
        "/admin/communications/referral-partners/1/notify",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ idempotencyKey: "SM-cust-ref-1" }) }),
      );
    });
    expect(screen.getByText(/Heads-up text sent to Suncoast Mowing Test/i)).toBeInTheDocument();

    // A second accepted referral to the SAME partner resets the bar with a fresh send action.
    rerender(
      <PartnerHeadsUpBar
        partner={{ ...SAMPLE_PARTNER_ROW, referralNonce: "SM-cust-ref-2" }}
        canSendSms
        onDismiss={() => {}}
      />,
    );
    expect(screen.queryByText(/Heads-up text sent to Suncoast Mowing Test/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send heads-up text/i })).not.toBeDisabled();
  });

  it("ignores stale notify completions from an earlier referral after switching or remounting", async () => {
    let resolveFirst;
    let resolveSecond;
    adminFetch
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));

    const { rerender } = render(
      <PartnerHeadsUpBar
        partner={{ ...SAMPLE_PARTNER_ROW, referralNonce: "SM-ref-1" }}
        canSendSms
        onDismiss={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Send heads-up text/i }));
    expect(screen.getByRole("button", { name: /Sending/i })).toBeDisabled();

    // Dismiss and open a new referral while Referral #1 is still in flight.
    rerender(<PartnerHeadsUpBar partner={null} canSendSms onDismiss={() => {}} />);
    rerender(
      <PartnerHeadsUpBar
        partner={{ ...SAMPLE_PARTNER_ROW, partnerId: 2, businessName: "Bay Irrigation Test", referralNonce: "SM-ref-2" }}
        canSendSms
        onDismiss={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: /Send heads-up text/i })).not.toBeDisabled();

    // Start Referral #2, then let Referral #1 settle — Referral #2 must stay in-flight and unsent.
    fireEvent.click(screen.getByRole("button", { name: /Send heads-up text/i }));
    expect(screen.getByRole("button", { name: /Sending/i })).toBeDisabled();

    resolveFirst({ ok: true, sent: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByText(/Heads-up text sent/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Sending/i })).toBeDisabled();

    resolveSecond({ ok: true, sent: true });
    await waitFor(() => {
      expect(screen.getByText(/Heads-up text sent to Bay Irrigation Test/i)).toBeInTheDocument();
    });
  });

  it("ReferralPartnersCard creates, toggles, and removes partners", async () => {
    const onChanged = vi.fn();
    adminFetch.mockResolvedValue({ ok: true, partner: SAMPLE_PARTNER_ROW });

    render(
      <MemoryRouter>
        <ReferralPartnersCard
          partners={[{ ...SAMPLE_PARTNER_ROW, active: true, notifySmsEnabled: false }]}
          partnerNotifySmsEnabled={false}
          onChanged={onChanged}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText(/Suncoast Mowing Test/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "Heads-up for Suncoast Mowing Test" }));
    await waitFor(() => {
      expect(adminFetch).toHaveBeenCalledWith(
        "/admin/communications/referral-partners/1",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ notifySmsEnabled: true, expectedPhoneE164: "+19415550142" }),
        }),
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => {
      expect(adminFetch).toHaveBeenCalledWith(
        "/admin/communications/referral-partners/1",
        expect.objectContaining({ method: "PATCH", body: JSON.stringify({ active: false }) }),
      );
    });

    fireEvent.change(screen.getByLabelText(/Business name/i), { target: { value: "Bay Wildlife Test" } });
    fireEvent.change(screen.getByLabelText(/Trade \/ service/i), { target: { value: "Wildlife Removal" } });
    fireEvent.change(screen.getByLabelText(/^Phone/i), { target: { value: "9415550188" } });
    fireEvent.click(screen.getByRole("button", { name: /Add referral partner/i }));
    await waitFor(() => {
      expect(adminFetch).toHaveBeenCalledWith(
        "/admin/communications/referral-partners",
        expect.objectContaining({ method: "POST" }),
      );
    });
    expect(onChanged).toHaveBeenCalled();
  });

  it("every partner row waits while one change is being saved, so no tap is dropped unseen", async () => {
    let finish;
    adminFetch.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(
      <MemoryRouter>
        <ReferralPartnersCard
          partners={[
            { ...SAMPLE_PARTNER_ROW, active: true },
            { ...SAMPLE_PARTNER_ROW, id: 2, businessName: "Bay Wildlife Test", active: true },
          ]}
          onChanged={() => {}}
        />
      </MemoryRouter>,
    );
    const pauses = screen.getAllByRole("button", { name: "Pause" });
    fireEvent.click(pauses[0]);
    await waitFor(() => expect(pauses[1]).toBeDisabled());
    expect(screen.getByRole("button", { name: "Remove Bay Wildlife Test" })).toBeDisabled();
    finish({ ok: true });
    await waitFor(() => expect(pauses[1]).toBeEnabled());
  });

  it("an empty partner list shows the title and the add form only: no filler line, no example text", () => {
    render(<MemoryRouter><ReferralPartnersCard partners={[]} onChanged={() => {}} /></MemoryRouter>);
    expect(screen.getByText("Referral partners")).toBeInTheDocument();
    expect(screen.queryByText("No partners yet")).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Business name/i)).toBeInTheDocument();
    expect(document.querySelectorAll("[placeholder]")).toHaveLength(0);
  });

  it("confirms a new partner in one short line, and says a partner's heads-up consent once", async () => {
    adminFetch.mockResolvedValue({ ok: true });
    render(
      <MemoryRouter>
        <ReferralPartnersCard partners={[{ ...SAMPLE_PARTNER_ROW, active: true, notifySmsEnabled: true }]} onChanged={() => {}} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("switch", { name: "Heads-up for Suncoast Mowing Test" })).toBeChecked();
    // Saved at once, so PageSwipe must not count it as a form's unsaved switch.
    expect(screen.getByRole("switch", { name: "Heads-up for Suncoast Mowing Test" }).closest(".ui-switch-row")).toBeNull();
    expect(screen.queryByText("Heads-up SMS OK")).not.toBeInTheDocument();
    // The remove X is a full 44 px tap target.
    expect(screen.getByRole("button", { name: "Remove Suncoast Mowing Test" }).className).toContain("min-w-11");

    fireEvent.change(screen.getByLabelText(/Business name/i), { target: { value: "Bay Wildlife Test" } });
    fireEvent.change(screen.getByLabelText(/Trade \/ service/i), { target: { value: "Wildlife Removal" } });
    fireEvent.change(screen.getByLabelText(/^Phone/i), { target: { value: "9415550188" } });
    const add = screen.getByRole("button", { name: "Add referral partner" });
    fireEvent.click(add);
    expect(await screen.findByText("Bay Wildlife Test added.")).toBeInTheDocument();
    expect(add).toHaveTextContent("Add referral partner");
  });
});
