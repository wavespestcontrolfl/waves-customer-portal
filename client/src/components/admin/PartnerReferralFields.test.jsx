// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PartnerReferralFields, PartnerReferralBadge } from "./PartnerReferralFields";
import { adminFetch } from "../../utils/admin-fetch";

vi.mock("../../utils/admin-fetch", () => ({
  adminFetch: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PartnerReferralFields & PartnerReferralBadge", () => {
  it("lazy-loads active partners, sets referral_partner_id, and toggles homeowner permission checkbox", async () => {
    adminFetch.mockResolvedValue({
      partners: [
        { id: 3, businessName: "Suncoast Mowing", trade: "Mowing Crew", active: true },
        { id: 4, businessName: "Paused Pools", trade: "Pool Service", active: false },
      ],
    });
    let state = {};
    const setFormData = (updater) => {
      state = typeof updater === "function" ? updater(state) : updater;
    };

    const { rerender } = render(<PartnerReferralFields formData={state} setFormData={setFormData} />);
    await waitFor(() => expect(screen.getByRole("option", { name: "Suncoast Mowing (Mowing Crew)" })).toBeTruthy());
    expect(screen.queryByRole("option", { name: /Paused Pools/ })).toBeNull();

    fireEvent.change(screen.getByLabelText("Referral Partner"), { target: { value: "3" } });
    expect(state.referral_partner_id).toBe(3);

    rerender(<PartnerReferralFields formData={state} setFormData={setFormData} />);
    expect(screen.getByText(/Automated texts and emails stay paused/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox"));
    expect(state.partner_referral_meta).toEqual({ homeowner_permission_confirmed: true });
  });

  it("renders manual-call-only badge on partner-referred leads until direct opt-in", () => {
    const { rerender } = render(
      <PartnerReferralBadge lead={{ referral_partner_id: 3, referral_partner_name: "Suncoast Mowing", partner_referral_meta: null }} />,
    );
    expect(screen.getByText("Partner: Suncoast Mowing · manual call only")).toBeTruthy();

    rerender(
      <PartnerReferralBadge lead={{ referral_partner_id: null, partner_comms_hold: true, partner_referral_meta: { direct_homeowner_opt_in: "true" } }} />,
    );
    expect(screen.getByText("Partner referral · manual call only")).toBeTruthy();

    rerender(
      <PartnerReferralBadge lead={{ id: "lead-1", referral_partner_id: 3, referral_partner_name: "Suncoast Mowing", partner_referral_meta: { direct_homeowner_opt_in: true } }} />,
    );
    expect(screen.getByText("Partner: Suncoast Mowing · direct opt-in recorded")).toBeTruthy();
  });

  it("lets staff record direct homeowner opt-in after intake via explicit confirm and PUT /admin/leads/:id", async () => {
    adminFetch.mockResolvedValue({
      lead: { id: "lead-99", partner_referral_meta: { homeowner_permission_confirmed: true, direct_homeowner_opt_in: true } },
    });
    const onOptInRecorded = vi.fn();
    const { rerender } = render(
      <PartnerReferralBadge
        lead={{
          id: "lead-99",
          referral_partner_id: 3,
          referral_partner_name: "Suncoast Mowing",
          partner_comms_hold: true,
          partner_referral_meta: { homeowner_permission_confirmed: true },
        }}
        onOptInRecorded={onOptInRecorded}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Record homeowner opt-in" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm opt-in" }));

    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(
      "/admin/leads/lead-99",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({
          partner_referral_meta: { homeowner_permission_confirmed: true, direct_homeowner_opt_in: true },
          seen_contact: {},
        }),
      }),
    ));
    expect(onOptInRecorded).toHaveBeenCalled();
    expect(screen.getByText("Partner: Suncoast Mowing · direct opt-in recorded")).toBeTruthy();

    rerender(
      <PartnerReferralBadge
        lead={{
          id: "lead-99",
          phone: "+19415550999",
          updated_at: "2026-12-19T00:05:00.000Z",
          referral_partner_id: 3,
          referral_partner_name: "Suncoast Mowing",
          partner_comms_hold: true,
          partner_referral_meta: { homeowner_permission_confirmed: true, direct_homeowner_opt_in: false },
        }}
        onOptInRecorded={onOptInRecorded}
      />,
    );
    expect(screen.getByText("Partner: Suncoast Mowing · manual call only")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Record homeowner opt-in" })).toBeTruthy();
  });
});
