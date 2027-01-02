// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import BuyerViewRow from "./BuyerViewRow";

const PROFIT = { marginPct: 14.2, ebitda: 31000, fieldPay: 12000, officePay: 2000, ownerPaidProfit: 17000, sde: 31000, sdeMonthsCounted: 12, monthsCounted: 12, ownerPay: { officeMonths: 12, fieldMonths: 12, months: 12, missingMonths: 0 } };
const DATA = {
  months: { count: 12, from: "2025-06-01", to: "2026-05-01" },
  revenue: { value: 120000, growthPct: 12.5, monthsCounted: 12 },
  series: [{ month: "2026-04-01", revenue: 9000 }, { month: "2026-05-01", revenue: 11000 }],
  recurring: { share: 61.2, monthsCounted: 12 },
  planRevenueKept: { pct: 94.1, customers: 40 },
  topCustomers: { pct: 9.4, customers: 200 },
  grossMargin: { bookPct: 48.3 },
  ownerProfit: PROFIT,
  officeCost: { perStop: 11.5 },
  pnlIncompleteMonths: [],
};
const show = (over = {}) => render(<BuyerViewRow data={{ ...DATA, ...over }} />);

describe("BuyerViewRow", () => {
  afterEach(cleanup);

  test("four charts, each opening with its point", () => {
    show();
    expect(screen.getByText("$17,000 is left after your pay, 14% of revenue")).toBeInTheDocument();
    expect(screen.getByText("−$12,000")).toBeInTheDocument();
    expect(screen.getByText("Revenue grew 12.5% in a year")).toBeInTheDocument();
    expect(screen.getByText("Plans from a year ago still bring in 94.1% of their work")).toBeInTheDocument();
    expect(screen.getByText("The 10 biggest customers bring in 9.4% of the money")).toBeInTheDocument();
    expect(screen.getByText("90.6%")).toBeInTheDocument();
  });

  test("with no pay counted it says so and shows no pay rows", () => {
    show({ ownerProfit: { ...PROFIT, fieldPay: 0, officePay: 0, ownerPaidProfit: 31000 } });
    expect(screen.getByText("EBITDA is $31,000, before any pay for you")).toBeInTheDocument();
    expect(screen.queryByText("Left after your pay")).not.toBeInTheDocument();
  });

  test("pay counted only for field work, or only in some months, is not called all of it", () => {
    const { unmount } = show({ ownerProfit: { ...PROFIT, officePay: 0, ownerPaidProfit: 19000, ownerPay: { officeMonths: 0, fieldMonths: 12, months: 12, missingMonths: 12 } } });
    expect(screen.getByText("$19,000 is left after your field pay, 14% of revenue")).toBeInTheDocument();
    expect(screen.getByText("Left after your field pay")).toBeInTheDocument();
    expect(screen.queryByText(/pay missing/)).not.toBeInTheDocument();
    unmount();
    show({ ownerProfit: { ...PROFIT, ownerPay: { officeMonths: 9, fieldMonths: 12, months: 12, missingMonths: 3 } } });
    expect(screen.getByText("Last 12 months · pay missing in 3")).toBeInTheDocument();
  });

  test("a loss after pay is said plainly", () => {
    show({ ownerProfit: { ...PROFIT, ebitda: 10000, ownerPaidProfit: -4000, marginPct: -3 } });
    expect(screen.getByText("Your pay is $4,000 more than the business makes")).toBeInTheDocument();
    expect(screen.getByText("−$4,000")).toHaveClass("text-alert-fg");
  });

  test("without a year to compare, revenue names its best month and says how many months", () => {
    show({ revenue: { value: 20000, growthPct: null, monthsCounted: 2 } });
    expect(screen.getByText("May brought in the most, $11,000")).toBeInTheDocument();
    expect(screen.getByText("May brought in the most, $11,000").closest("figure")).toHaveTextContent("2 of the last 12 months");
  });

  test("a chart with nothing behind it is left out, and nothing at all leaves no section", () => {
    const none = { planRevenueKept: { pct: null, customers: 0 }, topCustomers: { pct: null, customers: 3 }, series: [], ownerProfit: { ...PROFIT, monthsCounted: 0 } };
    expect(show(none).container).toBeEmptyDOMElement();
  });

  test.each(["months", "revenue", "recurring", "planRevenueKept", "grossMargin", "ownerProfit", "officeCost"])(
    "a response missing %s shows the unavailable state", (missing) => {
      show({ [missing]: undefined });
      expect(screen.getByText("Could not load buyer view.")).toBeInTheDocument();
    },
  );

  test("a read that failed by itself is that card only, with a retry", () => {
    const retry = vi.fn();
    render(<BuyerViewRow data={{ ...DATA, topCustomers: { error: "unavailable" } }} onRetry={retry} />);
    expect(screen.getByText("Could not load biggest customers.")).toBeInTheDocument();
    expect(screen.getByText("$17,000")).toBeInTheDocument();
  });

  test("loading and failed loads show no charts", () => {
    const { rerender } = render(<BuyerViewRow data={null} pending />);
    expect(screen.getByText("Loading buyer view…")).toBeInTheDocument();
    rerender(<BuyerViewRow data={null} pending={false} onRetry={vi.fn()} />);
    expect(screen.getByText("Could not load buyer view.")).toBeInTheDocument();
  });

  test("months whose card fees are behind are named", () => {
    show({ pnlIncompleteMonths: ["2026-05-01"] });
    expect(screen.getByText(/Card fees and refunds are not up to date for May/)).toBeInTheDocument();
  });
});
