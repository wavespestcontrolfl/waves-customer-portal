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
      <PartnerReferralBadge lead={{ referral_partner_id: 3, referral_partner_name: "Suncoast Mowing", partner_referral_meta: { direct_homeowner_opt_in: true } }} />,
    );
    expect(screen.getByText("Partner: Suncoast Mowing")).toBeTruthy();
  });
});
