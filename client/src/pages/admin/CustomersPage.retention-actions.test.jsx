// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CustomerIntelligenceTab } from "../../components/admin/CustomerIntelligenceTab";

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function response(body, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json" },
  }));
}

const DAY_MS = 86400000;
const daysAgoIso = (days) => new Date(Date.now() - days * DAY_MS).toISOString();

function summary(overrides = {}) {
  return {
    totalCustomers: 2,
    pendingOutreach: [
      { id: "sms-outreach", customer_id: "cust-avery", created_at: daysAgoIso(1), first_name: "Avery", last_name: "Customer", outreach_type: "sms", outreach_strategy: "service_check_in", message_content: "Synthetic SMS draft" },
      { id: "call-outreach", customer_id: "cust-blair", created_at: daysAgoIso(2), first_name: "Blair", last_name: "Customer", outreach_type: "call", outreach_strategy: "personal_call", message_content: "Synthetic call notes" },
    ],
    upsells: [
      { id: "upsell-one", first_name: "Casey", last_name: "Customer", waveguard_tier: "Silver", recommended_service: "mosquito_control", estimated_monthly_value: 20, confidence: 0.9 },
    ],
    upsellTotalMonthly: 20,
    ...overrides,
  };
}

function writesFor(pathPart) {
  return fetch.mock.calls.filter(
    ([url, options = {}]) =>
      String(url).includes(pathPart) && options.method && options.method !== "GET",
  );
}

async function openTab() {
  render(<CustomerIntelligenceTab />);
  return screen.findByRole("button", { name: "Run Scan Now" });
}

describe("CustomerIntelligenceTab retention actions", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("waves_admin_token", "test-token");
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("single-flights scan, approve, skip, and upsell submissions", async () => {
    const pending = {
      scan: deferred(),
      approve: deferred(),
      skip: deferred(),
      upsell: deferred(),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url, options = {}) => {
        const path = String(url);
        if (!options.method) return response(summary());
        if (path.endsWith("/scan")) return pending.scan.promise;
        if (path.endsWith("/sms-outreach/approve")) return pending.approve.promise;
        if (path.endsWith("/call-outreach/skip")) return pending.skip.promise;
        if (path.endsWith("/upsell-one")) return pending.upsell.promise;
        return response({});
      }),
    );
    const scan = await openTab();
    const approve = screen.getByRole("button", { name: "Yes Approve & Send" });
    const skip = screen.getAllByRole("button", { name: "Skip" })[1];
    const pitch = screen.getByRole("button", { name: "Pitch" });
    [scan, approve, skip, pitch].forEach((button) => {
      fireEvent.click(button);
      fireEvent.click(button);
      expect(button).toBeDisabled();
    });

    expect(writesFor("/scan")).toHaveLength(1);
    expect(writesFor("/sms-outreach/approve")).toHaveLength(1);
    expect(writesFor("/call-outreach/skip")).toHaveLength(1);
    expect(writesFor("/upsell-one")).toHaveLength(1);
  });

  it("renders every Opportunities text and action at 14px or larger", async () => {
    vi.stubGlobal("fetch", vi.fn(() => response(summary())));
    await openTab();
    const small = [...document.querySelectorAll("[style*='font-size']")]
      .map((el) => [el.textContent.trim().slice(0, 30), parseFloat(el.style.fontSize)])
      .filter(([, size]) => size < 14);
    expect(small).toEqual([]);
    expect(screen.getByRole("button", { name: "Yes Approve & Send" })).toHaveStyle({ fontSize: "14px" });
    expect(screen.getByText(/Synthetic SMS draft/)).toHaveStyle({ fontSize: "14px" });
  });

  it.each([
    ["sms", "sent", "Yes Approve & Send", "Retention SMS sent."],
    ["sms", "blocked", "Yes Approve & Send", "Retention SMS was blocked and was not sent."],
    ["sms", "approved", "Yes Approve & Send", "Retention SMS approval is recorded; delivery is not confirmed."],
    ["call", "approved", "Yes Approve & Call", "Call outreach approved for manual follow-up."],
  ])("reports a %s approval result of %s accurately", async (type, status, buttonName, message) => {
    let summaryReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url, options = {}) => {
        const path = String(url);
        if (path.endsWith(`/${type}-outreach/approve`) && options.method === "PUT") {
          return response({ outreach: { id: `${type}-outreach`, outreach_type: type, status } });
        }
        if (!options.method) {
          summaryReads += 1;
          return response(
            summaryReads === 1
              ? summary()
              : summary({ pendingOutreach: [] }),
          );
        }
        return response({});
      }),
    );
    await openTab();
    fireEvent.click(screen.getByRole("button", { name: buttonName }));
    expect(await screen.findByText(message)).toHaveAttribute("role", "status");
    expect(screen.queryByText(/Retention SMS sent\./)).toBe(
      status === "sent" ? screen.getByText(message) : null,
    );
  });

  it.each(["approve", "scan"])("retries only the summary GET after a successful %s whose refresh fails", async (action) => {
    let summaryReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url, options = {}) => {
        const path = String(url);
        if (path.endsWith("/sms-outreach/approve") && options.method === "PUT") {
          return response({ outreach: { id: "sms-outreach", outreach_type: "sms", status: "sent" } });
        }
        if (path.endsWith("/scan") && options.method === "POST") return response({ scanned: true });
        if (!options.method) {
          summaryReads += 1;
          if (summaryReads === 1) return response(summary());
          if (summaryReads === 2) {
            return response({ error: "Refresh unavailable" }, 503);
          }
          return response(summary({ pendingOutreach: [] }));
        }
        return response({});
      }),
    );
    await openTab();
    fireEvent.click(screen.getByRole("button", {
      name: action === "approve" ? "Yes Approve & Send" : "Run Scan Now",
    }));

    expect(
      await screen.findByText(/Latest results could not be refreshed/i),
    ).toHaveAttribute("role", "status");
    if (action === "approve") {
      expect(screen.queryByText("Synthetic SMS draft")).not.toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("button", {
      name: action === "approve" ? "Retry results" : "Retry scan results",
    }));
    await waitFor(() => expect(summaryReads).toBe(3));
    expect(writesFor(action === "approve" ? "/sms-outreach/approve" : "/scan")).toHaveLength(1);
  });

  it("checks current status before allowing an ambiguous approval retry", async () => {
    let summaryReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url, options = {}) => {
        const path = String(url);
        if (path.endsWith("/sms-outreach/approve") && options.method === "PUT") {
          return response({ error: "Approval response unavailable" }, 503);
        }
        if (!options.method) {
          summaryReads += 1;
          return response(summary());
        }
        return response({});
      }),
    );
    await openTab();
    fireEvent.click(screen.getByRole("button", { name: "Yes Approve & Send" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/refresh current status before trying again/i);
    const smsRow = screen.getByText(/Synthetic SMS draft/).parentElement;
    expect(within(smsRow).getByRole("button", { name: "Skip" })).toBeDisabled();
    fireEvent.click(within(smsRow).getByRole("button", { name: "Check status" }));
    await waitFor(() =>
      expect(
        within(smsRow).getByRole("button", { name: "Yes Approve & Send" }),
      ).toBeEnabled(),
    );
    expect(summaryReads).toBe(2);
    expect(writesFor("/sms-outreach/approve")).toHaveLength(1);
  });

  it("keeps an ambiguous approval locked when an older summary request finishes", async () => {
    const olderSummary = deferred();
    let summaryReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url, options = {}) => {
        const path = String(url);
        if (path.endsWith("/scan") && options.method === "POST") {
          return response({ scanned: true });
        }
        if (path.endsWith("/sms-outreach/approve") && options.method === "PUT") {
          return response({ error: "Approval response unavailable" }, 503);
        }
        if (!options.method) {
          summaryReads += 1;
          return summaryReads === 1 ? response(summary()) : olderSummary.promise;
        }
        return response({});
      }),
    );
    await openTab();
    fireEvent.click(screen.getByRole("button", { name: "Run Scan Now" }));
    await waitFor(() => expect(summaryReads).toBe(2));
    fireEvent.click(screen.getByRole("button", { name: "Yes Approve & Send" }));
    await screen.findByText(/refresh current status before trying again/i);

    olderSummary.resolve(new Response(JSON.stringify(summary()), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));

    const smsRow = screen.getByText(/Synthetic SMS draft/).parentElement;
    await waitFor(() =>
      expect(within(smsRow).getByRole("button", { name: "Check status" })).toBeEnabled(),
    );
    expect(within(smsRow).getByRole("button", { name: "Skip" })).toBeDisabled();
    expect(writesFor("/sms-outreach/approve")).toHaveLength(1);
  });

  it.each([
    ["scan", "/scan", "Customer intelligence scan failed. Try again."],
    ["skip", "/sms-outreach/skip", "Retention outreach could not be skipped. Try again."],
    ["upsell", "/upsell-one", "Upsell status could not be updated. Try again."],
  ])("re-enables the %s control after a definite failure", async (kind, pathPart, message) => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url, options = {}) =>
        options.method
          ? response({ error: "Synthetic failure" }, 503)
          : response(summary()),
      ),
    );
    await openTab();
    const button =
      kind === "scan"
        ? screen.getByRole("button", { name: "Run Scan Now" })
        : kind === "skip"
          ? screen.getAllByRole("button", { name: "Skip" })[0]
          : screen.getByRole("button", { name: "Pitch" });
    fireEvent.click(button);
    expect(await screen.findByText(message)).toHaveAttribute("role", "alert");
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(writesFor(pathPart)).toHaveLength(2));
  });

  it("keeps approve and skip unavailable to technicians", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    vi.stubGlobal("fetch", vi.fn(() => response(summary())));
    await openTab();
    expect(
      screen.getByRole("button", { name: "Yes Approve & Send" }),
    ).toBeDisabled();
    screen.getAllByRole("button", { name: "Skip" }).forEach((button) =>
      expect(button).toBeDisabled(),
    );
  });

  it("shows only current latest-per-customer drafts and hides old, duplicate, invalid, or future drafts", async () => {
    let summaryReads = 0;
    const mixedSummary = summary({
      pendingOutreach: [
        { id: "future-draft", customer_id: "cust-future", created_at: daysAgoIso(-1), first_name: "Future", last_name: "Customer", outreach_type: "sms", outreach_strategy: "service_check_in", message_content: "Future draft" },
        { id: "sms-outreach", customer_id: "cust-avery", created_at: daysAgoIso(1), first_name: "Avery", last_name: "Customer", outreach_type: "sms", outreach_strategy: "service_check_in", message_content: "Latest Avery draft" },
        { id: "call-outreach", customer_id: "cust-blair", created_at: daysAgoIso(3), first_name: "Blair", last_name: "Customer", outreach_type: "call", outreach_strategy: "personal_call", message_content: "Latest Blair draft" },
        { id: "dup-avery", customer_id: "cust-avery", created_at: daysAgoIso(5), first_name: "Avery", last_name: "Customer", outreach_type: "sms", outreach_strategy: "service_check_in", message_content: "Older duplicate Avery draft" },
        { id: "old-draft", customer_id: "cust-old", created_at: daysAgoIso(31), first_name: "Old", last_name: "Customer", outreach_type: "sms", outreach_strategy: "service_check_in", message_content: "Stale 31-day draft" },
        { id: "undated-draft", customer_id: "cust-undated", created_at: null, first_name: "Undated", last_name: "Customer", outreach_type: "sms", outreach_strategy: "service_check_in", message_content: "Undated draft" },
        { id: "invalid-draft", customer_id: "cust-invalid", created_at: "not-a-date", first_name: "Invalid", last_name: "Customer", outreach_type: "sms", outreach_strategy: "service_check_in", message_content: "Invalid date draft" },
      ],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((url, options = {}) => {
        const path = String(url);
        if (path.endsWith("/sms-outreach/approve") && options.method === "PUT") {
          return response({ outreach: { id: "sms-outreach", outreach_type: "sms", status: "sent" } });
        }
        if (!options.method) {
          summaryReads += 1;
          return summaryReads === 1 ? response(mixedSummary) : response({ error: "Refresh unavailable" }, 503);
        }
        return response({});
      }),
    );
    await openTab();
    expect(screen.getByText("Pending Retention Outreach (2)")).toBeInTheDocument();
    expect(screen.getByText(/Latest Avery draft/)).toBeInTheDocument();
    expect(screen.getByText(/Latest Blair draft/)).toBeInTheDocument();
    expect(screen.queryByText(/Older duplicate Avery draft/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Stale 31-day draft/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Future draft/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Undated draft/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Invalid date draft/)).not.toBeInTheDocument();
    expect(
      screen.getByText(/5 older, duplicate, or undated pending drafts are hidden/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Yes Approve & Send" }));
    await screen.findByText(/Latest results could not be refreshed/i);
    expect(screen.queryByText(/Latest Avery draft/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Older duplicate Avery draft/)).not.toBeInTheDocument();
    expect(screen.getByText("Pending Retention Outreach (1)")).toBeInTheDocument();
  });
});
