// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import CheckDepositsSection from "./CheckDepositsSection";

beforeEach(() => {
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "u1", role: "admin", name: "Fixture Admin" }));
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("CheckDepositsSection & RecordCheckDepositModal", () => {
  const sampleChecks = [
    {
      id: "chk-1",
      customer_id: "cust-1",
      customer_name: "Avery Example",
      check_number: "1042",
      amount_cents: 26030,
      received_date: "2026-12-15",
      status: "received",
      has_photo: true,
      deposit_txn_date: null,
      notes: "Front office mail",
      invoices: [
        { invoice_id: "inv-1", invoice_number: "WPC-TEST-1001", amount_cents: 15500, status: "paid" },
        { invoice_id: "inv-2", invoice_number: "WPC-TEST-1002", amount_cents: 10530, status: "paid" },
      ],
    },
    {
      id: "chk-2",
      customer_id: "cust-2",
      customer_name: "Jordan Example",
      check_number: "2099",
      amount_cents: 17500,
      received_date: "2026-12-10",
      status: "deposited",
      has_photo: false,
      deposit_txn_date: "2026-12-12",
      notes: null,
      invoices: [{ invoice_id: "inv-3", invoice_number: "WPC-TEST-1003", amount_cents: 17500, status: "paid" }],
    },
    {
      id: "chk-3",
      customer_id: "cust-4",
      customer_name: "Casey Void",
      check_number: "3001",
      amount_cents: 9500,
      received_date: "2026-12-08",
      status: "voided",
      has_photo: false,
      deposit_txn_date: null,
      notes: null,
      invoices: [{ invoice_id: "inv-4", invoice_number: "WPC-TEST-1004", amount_cents: 9500, status: "sent" }],
    },
  ];
  const sampleOrphans = [
    {
      id: "orp-1",
      txn_date: "2026-12-14",
      amount_cents: 17500,
      account_label: "Capital One Checking 3965",
      description: "Mobile Deposit",
      candidates: [
        { invoice_id: "inv-open-1", invoice_number: "WPC-TEST-2001", customer_id: "cust-3", customer_name: "Taylor Example", amount_due_cents: 17500, status: "overdue" },
      ],
    },
  ];

  test("renders orphan card with NO candidate preselected, allows opening prefilled check modal, dismisses orphan, and views private signed check photo", async () => {
    const DISMISS = "/admin/invoices/check-deposits/orphans/orp-1/dismiss";
    const adminFetch = vi.fn(async (url) => {
      if (url.startsWith("/admin/invoices/check-deposits?")) return { checks: sampleChecks, orphans: sampleOrphans };
      if (url === "/admin/invoices/check-deposits/chk-1/photo-url") return { url: "https://signed.example.invalid/check.jpg", expiresInSeconds: 60 };
      if (url.startsWith("/admin/invoices?customer_id=cust-3")) {
        return {
          invoices: [
            { id: "inv-open-1", invoice_number: "WPC-TEST-2001", title: "Quarterly pest", status: "overdue", total: "175.00", credit_applied: "0", amount_paid: "0" },
            { id: "inv-sched-3", invoice_number: "WPC-TEST-2002", title: "Scheduled", status: "scheduled", total: "175.00", credit_applied: "0", amount_paid: "0" },
            { id: "inv-part-3", invoice_number: "WPC-TEST-2003", title: "Part paid", status: "sent", total: "200.00", credit_applied: "0", amount_paid: "25.00" },
          ],
        };
      }
      if (url === DISMISS) return { ok: true };
      return {};
    });
    const adminUpload = vi.fn(async () => ({ ok: true, check: { id: "chk-new", invoices: [{ invoiceId: "inv-open-1" }] } }));
    const showToast = vi.fn();

    const at = (section) => <CheckDepositsSection section={section} adminFetch={adminFetch} adminUpload={adminUpload} showToast={showToast} isMobile={false} />;
    const { rerender } = render(at("all"));

    await waitFor(() => expect(screen.getByTestId("orphan-check-deposits-card")).toBeInTheDocument());
    expect(screen.queryByText("Paper checks (3)")).not.toBeInTheDocument();
    const select = screen.getByLabelText(/Select invoice for \$175\.00 bank deposit/i);
    expect(select.value).toBe("");
    const recordBtn = screen.getByRole("button", { name: /^Record check$/i });
    expect(recordBtn).toBeDisabled();

    fireEvent.change(select, { target: { value: "inv-open-1" } });
    expect(recordBtn).not.toBeDisabled();
    fireEvent.click(recordBtn);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Record check" })).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText(/Selected \$175\.00/i)).toBeInTheDocument());
    expect(screen.queryByText("WPC-TEST-2002")).not.toBeInTheDocument();
    expect(screen.queryByText("WPC-TEST-2003")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Check amount/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Record check \(\$175\.00\)/i }));
    await waitFor(() => expect(adminUpload).toHaveBeenCalledTimes(1));
    expect(adminUpload.mock.calls[0][1].get("orphanId")).toBe("orp-1");
    expect(adminUpload.mock.calls[0][1].get("customerId")).toBe("cust-3");

    // Recorded checks are open on Paid, and the deposits waiting for a person stay on All.
    rerender(at("paid"));
    expect(screen.queryByTestId("orphan-check-deposits-card")).not.toBeInTheDocument();
    expect(screen.getByText("Voided")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /View photo/i }));
    await waitFor(() => expect(screen.getByAltText(/Front of check 1042/i)).toHaveAttribute("src", "https://signed.example.invalid/check.jpg"));
    fireEvent.click(screen.getByRole("button", { name: /^Close$/i }));

    rerender(at("all"));
    const dismiss = () => fireEvent.click(screen.getByRole("button", { name: /^Dismiss$/i }));
    const question = () => within(screen.getByRole("dialog", { name: "Confirmation" }));
    dismiss();
    expect(question().getByText("Dismiss the $175.00 deposit? No invoice or bank record changes.")).toBeInTheDocument();
    fireEvent.click(question().getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(adminFetch.mock.calls.some(([url]) => url === DISMISS)).toBe(false);
    dismiss();
    fireEvent.click(question().getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(DISMISS, { method: "POST", body: JSON.stringify({ checkDepositIds: [] }) }));
  });

  test("Paid shows the newest three checks and any still awaiting deposit; Load shows the rest; other sections show neither card", async () => {
    const check = (n, status) => ({ ...sampleChecks[1], id: `c${n}`, customer_name: `Check ${n}`, status });
    const checks = [check(1, "deposited"), check(2, "deposited"), check(3, "deposited"), check(4, "deposited"), check(5, "received")];
    const adminFetch = vi.fn(async () => ({ checks, orphans: sampleOrphans }));
    const at = (section) => <CheckDepositsSection section={section} adminFetch={adminFetch} adminUpload={vi.fn()} isMobile={true} />;
    const { rerender } = render(at("paid"));
    await screen.findByText("Paper checks (5)");
    const names = () => screen.getAllByText(/^Check \d/).map((el) => el.textContent.slice(0, 7));
    expect(names()).toEqual(["Check 1", "Check 2", "Check 3", "Check 5"]);
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(names()).toHaveLength(5);
    rerender(at("overdue"));
    expect(screen.queryByTestId("recent-check-deposits-card")).not.toBeInTheDocument();
    expect(screen.queryByTestId("orphan-check-deposits-card")).not.toBeInTheDocument();
  });

  test("a deposit that fits two paid-by-check bills asks which one: nothing preselected, Match sends the picked check", async () => {
    const MATCH = "/admin/invoices/check-deposits/orphans/orp-2/match";
    const candidate = (id, name) => ({ check_deposit_ids: [id], invoice_number: `WPC-TEST-${id}`, customer_id: `cust-${id}`, customer_name: name, check_number: id === "a" ? "1042" : null, received_date: "2026-12-20", amount_due_cents: 11700 });
    const question = { id: "orp-2", txn_date: "2026-12-21", amount_cents: 11700, description: "Mobile Deposit", candidates: [candidate("a", "Avery Example"), candidate("b", "Jordan Example")] };
    const adminFetch = vi.fn(async (url) => (url.startsWith("/admin/invoices/check-deposits?") ? { checks: [], orphans: [question] } : { ok: true }));
    const showToast = vi.fn();
    render(<CheckDepositsSection section="all" adminFetch={adminFetch} adminUpload={vi.fn()} showToast={showToast} isMobile={true} />);
    const select = await screen.findByLabelText("Select check for $117.00 bank deposit");
    expect(select.value).toBe("");
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["Which check is this?", "WPC-TEST-a — Avery Example, #1042, Dec 20", "WPC-TEST-b — Jordan Example, Dec 20"]);
    const match = screen.getByRole("button", { name: "Match" });
    expect(match).toBeDisabled();
    fireEvent.change(select, { target: { value: "b" } });
    fireEvent.click(match);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(MATCH, { method: "POST", body: JSON.stringify({ checkDepositIds: ["b"] }) }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith("Deposit matched to the check."));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(await screen.findByText("Is the $117.00 deposit none of these checks? They will not be offered for it again.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "None of these" }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(MATCH.replace("match", "dismiss"), { method: "POST", body: JSON.stringify({ checkDepositIds: ["a", "b"] }) }));
  });

  test("records multi-invoice check with optional front photo and handles 409 duplicate check confirmation retry", async () => {
    const adminFetch = vi.fn(async (url) => {
      if (url.startsWith("/admin/invoices/check-deposits?")) return { checks: [], orphans: [] };
      if (url.startsWith("/admin/invoices/customers/search")) return { customers: [{ id: "cust-1", first_name: "Avery", last_name: "Example", phone: "9415550100" }] };
      if (url.startsWith("/admin/invoices?customer_id=cust-1")) {
        return {
          invoices: [
            { id: "inv-1", invoice_number: "WPC-TEST-1001", title: "Pest service", status: "sent", total: "155.00", credit_applied: "0", amount_paid: "0" },
            { id: "inv-2", invoice_number: "WPC-TEST-1002", title: "Lawn service", status: "overdue", total: "105.30", credit_applied: "0", amount_paid: "0" },
            { id: "inv-draft", invoice_number: "WPC-TEST-DRAFT", title: "Draft", status: "draft", total: "99.00", credit_applied: "0", amount_paid: "0" },
            { id: "inv-proc", invoice_number: "WPC-TEST-PROC", title: "Processing", status: "processing", total: "80.00", credit_applied: "0", amount_paid: "0" },
            { id: "inv-held", invoice_number: "WPC-TEST-HELD", title: "Held", status: "sent", scheduled_send_error: "chemical_addon_review:svc-1", total: "80.00", credit_applied: "0", amount_paid: "0" },
            { id: "inv-withdrawn", invoice_number: "WPC-TEST-PAYER", title: "Withdrawn", status: "sent", scheduled_send_error: "payer_billed:9", total: "80.00", credit_applied: "0", amount_paid: "0" },
          ],
        };
      }
      return {};
    });
    const dupErr = Object.assign(new Error("A check with that number is already recorded for this customer — confirm duplicate check to proceed"), { status: 409 });
    const adminUpload = vi.fn()
      .mockRejectedValueOnce(dupErr)
      .mockResolvedValueOnce({ ok: true, check: { id: "chk-9", invoices: [{ invoiceId: "inv-1" }, { invoiceId: "inv-2" }] } });
    const showToast = vi.fn();
    const onCloseModal = vi.fn();

    render(<CheckDepositsSection section="all" adminFetch={adminFetch} adminUpload={adminUpload} showToast={showToast} modalOpen={true} onCloseModal={onCloseModal} isMobile={false} />);

    fireEvent.change(screen.getByLabelText(/^Customer$/i), { target: { value: "Avery" } });
    await waitFor(() => expect(screen.getByText("Avery Example")).toBeInTheDocument());
    fireEvent.click(screen.getByText("Avery Example"));

    await waitFor(() => expect(screen.getByText("WPC-TEST-1001")).toBeInTheDocument());
    expect(screen.queryByText("WPC-TEST-DRAFT")).not.toBeInTheDocument();
    expect(screen.queryByText("WPC-TEST-PROC")).not.toBeInTheDocument();
    expect(screen.queryByText("WPC-TEST-HELD")).not.toBeInTheDocument();
    expect(screen.queryByText("WPC-TEST-PAYER")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("WPC-TEST-1001"));
    fireEvent.click(screen.getByText("WPC-TEST-1002"));
    expect(screen.getByText(/Selected \$260\.30/i)).toBeInTheDocument();

    // Ordinary check MUST require an independently entered face amount matching selected invoices.
    expect(screen.getByRole("button", { name: /Record check \(\$260\.30\)/i })).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Check amount/i), { target: { value: "250.00" } });
    expect(screen.getByText(/Check amount \(\$250\.00\) must match selected invoices \(\$260\.30\)/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Record check \(\$250\.00\)/i })).toBeDisabled();

    // A thousands comma counts; a comma in the wrong place does not.
    fireEvent.change(screen.getByLabelText(/Check amount/i), { target: { value: "1,234.56" } });
    expect(screen.getByText(/Check amount \(\$1,234\.56\) must match selected invoices/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Check amount/i), { target: { value: "12,34" } });
    expect(screen.queryByText(/must match selected invoices/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Record check \(\$260\.30\)/i })).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Check amount/i), { target: { value: "260.30" } });
    fireEvent.change(screen.getByLabelText(/Check number/i), { target: { value: "1042" } });
    fireEvent.click(screen.getByRole("button", { name: /Record check \(\$260\.30\)/i }));

    await waitFor(() => expect(screen.getByRole("button", { name: /Record duplicate anyway/i })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /Record duplicate anyway/i }));

    await waitFor(() => expect(adminUpload).toHaveBeenCalledTimes(2));
    const retryForm = adminUpload.mock.calls[1][1];
    expect(retryForm.get("amountCents")).toBe("26030");
    expect(retryForm.get("allowDuplicateCheck")).toBe("true");
    expect(JSON.parse(retryForm.get("invoiceIds"))).toEqual(["inv-1", "inv-2"]);
    expect(onCloseModal).toHaveBeenCalled();
  });
});
