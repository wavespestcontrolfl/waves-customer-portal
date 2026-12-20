// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render as rtlRender, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import ActionInbox from "./ActionInbox";

// Rows are router links now, so the card needs a router around it.
function Probe() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}
const render = (ui) =>
  rtlRender(
    <MemoryRouter initialEntries={["/admin/dashboard"]}>
      <Routes>
        <Route path="*" element={<>{ui}<Probe /></>} />
      </Routes>
    </MemoryRouter>,
  );

const ALERTS = [
  {
    id: "ar_overdue",
    kind: "alert",
    severity: "warn",
    count: 5,
    label: "5 invoices overdue",
    href: "/admin/invoices",
    amount: 2410,
  },
  {
    id: "estimates_expiring",
    kind: "action",
    severity: "warn",
    count: 2,
    label: "2 open estimates expiring within 3 days",
    href: "/admin/estimates",
    amount: 3120,
  },
  {
    id: "leads_awaiting_contact",
    kind: "action",
    severity: "critical",
    count: 3,
    label: "3 leads waiting over 30m for first contact",
    href: "/admin/leads",
  },
];

describe("ActionInbox", () => {
  afterEach(cleanup);

  it("ranks critical before warn, and actions before alerts within a severity", () => {
    render(<ActionInbox alerts={ALERTS} />);
    const labels = screen
      .getAllByRole("link")
      .map((a) => a.textContent);
    expect(labels[0]).toContain("3 leads waiting over 30m");
    expect(labels[1]).toContain("2 open estimates expiring");
    expect(labels[2]).toContain("5 invoices overdue");
  });

  it("deep-links each item and shows the at-stake amount", () => {
    render(<ActionInbox alerts={ALERTS} />);
    const links = screen.getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "/admin/leads",
      "/admin/estimates",
      "/admin/invoices",
    ]);
    // fmtMoneyCompact renders $3.1k for the expiring-estimates value.
    expect(screen.getByText("$3.1k")).toBeInTheDocument();
    expect(screen.getByText("1 critical")).toBeInTheDocument();
  });

  it("navigates in-app instead of reloading the page (F0565)", () => {
    render(<ActionInbox alerts={ALERTS} />);
    fireEvent.click(screen.getByText(/5 invoices overdue/));
    expect(screen.getByTestId("location").textContent).toBe("/admin/invoices");
  });

  it("keeps absolute URLs as plain anchors and renders href-less rows as text", () => {
    render(
      <ActionInbox
        alerts={[
          { id: "ext", kind: "action", severity: "warn", label: "External", href: "https://example.test/x" },
          { id: "rel", kind: "action", severity: "warn", label: "Protocol relative", href: "//example.test/y" },
          { id: "none", kind: "action", severity: "warn", label: "No destination" },
        ]}
      />,
    );
    const links = screen.getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://example.test/x", "//example.test/y"]);
    expect(screen.getByText(/No destination/).closest("a")).toBeNull();
  });

  it("still renders alerts that predate the kind field (treated as watch-state)", () => {
    render(
      <ActionInbox
        alerts={[
          { id: "legacy", severity: "warn", label: "Legacy alert", href: "/x" },
          ALERTS[2],
        ]}
      />,
    );
    const labels = screen.getAllByRole("link").map((a) => a.textContent);
    // The critical action outranks the kind-less legacy row.
    expect(labels[0]).toContain("3 leads waiting");
    expect(labels[1]).toContain("Legacy alert");
  });

  it("shows the all-clear state on a clean day", () => {
    render(<ActionInbox alerts={[]} />);
    expect(screen.getByText("Nothing needs you right now.")).toBeInTheDocument();
    expect(screen.getByText(/All clear/)).toBeInTheDocument();
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });

  it("never claims all-clear when alerts failed to load (null)", () => {
    render(<ActionInbox alerts={null} />);
    expect(
      screen.getByText(/Alerts couldn't be loaded/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/All clear/)).not.toBeInTheDocument();
    expect(
      screen.queryByText("Nothing needs you right now."),
    ).not.toBeInTheDocument();
  });

  it("never claims all-clear when the latest refresh failed and the kept value is empty", () => {
    render(<ActionInbox alerts={[]} stale />);
    expect(
      screen.getByText(/Alerts couldn't be refreshed/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/All clear/)).not.toBeInTheDocument();
    expect(
      screen.queryByText("Nothing needs you right now."),
    ).not.toBeInTheDocument();
  });

  it("keeps showing last-loaded items on a failed refresh, labeled stale", () => {
    render(
      <ActionInbox
        stale
        alerts={[
          { id: "a", kind: "action", severity: "warn", count: 1, label: "1 estimate expiring", href: "/admin/estimates" },
        ]}
      />,
    );
    expect(screen.getByRole("link")).toHaveTextContent("1 estimate expiring");
    expect(screen.getByText(/refresh failed, showing last loaded/)).toBeInTheDocument();
    expect(screen.queryByText(/All clear/)).not.toBeInTheDocument();
  });

  // The server fail-softs each check: a check that threw is missing from
  // `alerts` and listed in `failures`, on an otherwise successful 200.
  it("never claims all-clear when a check failed and nothing else is open", () => {
    render(<ActionInbox alerts={[]} failures={[{ id: "ar_overdue_60" }]} />);
    expect(screen.getByText("incomplete")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Nothing found in the checks that ran. 1 check couldn't run: invoices 60+ days overdue. Retrying automatically.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/All clear/)).not.toBeInTheDocument();
    expect(screen.queryByText("Nothing needs you right now.")).not.toBeInTheDocument();
  });

  it("has a plain name for every check the server can report as failed", () => {
    const services = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../server/services");
    const source = ["dashboard-alerts.js", "specialty-quote-alerts.js"]
      .map((file) => readFileSync(resolve(services, file), "utf8")).join("\n");
    const ids = new Set([...source.matchAll(/(?:failures\.push\(\{ id: |\{ id: )'([a-z0-9_]+)'/g)].map((m) => m[1]));
    expect(ids.size).toBeGreaterThan(15);
    for (const id of ids) {
      render(<ActionInbox alerts={[]} failures={[{ id }]} />);
      expect(screen.getByText(/1 check couldn't run: .+\. Retrying/), id).toBeInTheDocument();
      cleanup();
    }
  });

  it("keeps open items and names the checks that failed, counting unnamed ones", () => {
    render(
      <ActionInbox
        alerts={[
          { id: "a", kind: "action", severity: "warn", count: 1, label: "1 estimate expiring", href: "/admin/estimates" },
        ]}
        failures={[{ id: "payments_failed_today" }, { id: "check_added_later" }]}
      />,
    );
    expect(screen.getByRole("link")).toHaveTextContent("1 estimate expiring");
    expect(
      screen.getByText(
        "2 checks couldn't run: failed payments today and 1 more. This list may be missing items.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/All clear/)).not.toBeInTheDocument();
  });

  it("splits standing health alerts behind a toggle when urgent items exist, and expands them on click", () => {
    render(
      <ActionInbox
        alerts={[
          ALERTS[2],
          { id: "churn_at_risk", kind: "alert", tier: "standing", severity: "warn", count: 120, label: "120 customers at churn risk", href: "/admin/customers?healthRisk=at_risk" },
          { id: "autopay_coverage_low", kind: "action", tier: "standing", severity: "warn", count: 40, label: "Autopay covers 40% of recurring plans", href: "/admin/customers" },
        ]}
      />,
    );
    expect(screen.getByText(/3 leads waiting over 30m/)).toBeInTheDocument();
    expect(screen.getByText("1 critical · 2 standing")).toBeInTheDocument();
    expect(screen.queryByText(/120 customers at churn risk/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Standing health/i }));
    expect(screen.getByText(/120 customers at churn risk/)).toBeInTheDocument();
    expect(screen.getByText(/Autopay covers 40% of recurring plans/)).toBeInTheDocument();
  });

  it("shows standing health items open by default when there are no urgent items, and lets the user collapse them", () => {
    render(
      <ActionInbox
        alerts={[
          { id: "churn_at_risk", kind: "alert", tier: "standing", severity: "warn", count: 10, label: "10 customers at churn risk", href: "/admin/customers?healthRisk=at_risk" },
        ]}
      />,
    );
    expect(screen.getByText("1 standing")).toBeInTheDocument();
    expect(screen.getByText(/10 customers at churn risk/)).toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: /Standing health/i });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/10 customers at churn risk/)).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/10 customers at churn risk/)).toBeInTheDocument();
  });

  it("still says the load failed when the first fetch failed, whatever the flags", () => {
    render(<ActionInbox alerts={null} stale failures={[{ id: "ar_overdue_60" }]} />);
    expect(screen.getByText(/Alerts couldn't be loaded/)).toBeInTheDocument();
    expect(screen.getByText("unavailable")).toBeInTheDocument();
    expect(screen.queryByText(/All clear/)).not.toBeInTheDocument();
  });
});
