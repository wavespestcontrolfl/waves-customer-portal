// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import RouteCalculators, { fillRoute, hireBreakEven } from "./RouteCalculators";

afterEach(cleanup);
const data = {
  routeFill: { routeDaysAvailable: 20, stopsPerFullDay: 12, scheduledStops: 180 },
  hireInputs: { hourlyCost: 30, truckMonthly: 1000, revenuePerStop: 100, productsPerStop: 20 },
};
const result = (title, label) => within(screen.getByRole("region", { name: title })).getByText(label).nextSibling.textContent;

describe("the sums", () => {
  it("open stops become plan customers over a year; a full route needs none", () => {
    expect(fillRoute({ routeDays: 20, stopsPerDay: 12, booked: 180, visitsPerYear: 6 })).toEqual({ open: 60, customers: 130 });
    expect(fillRoute({ routeDays: 20, stopsPerDay: 12, booked: 300, visitsPerYear: 6 })).toEqual({ open: 0, customers: 0 });
    expect(fillRoute({ routeDays: 20, stopsPerDay: 12, booked: 180, visitsPerYear: 0 }).customers).toBeNull();
  });

  it("break-even is the monthly wage and truck over what a stop leaves", () => {
    // 30 x 40 x 52/12 + 1000 = 6,200 a month over 80 a stop = 77.5 stops, 3.58 a day
    const entries = { hourlyCost: 30, hoursPerWeek: 40, truckMonthly: 1000, revenuePerStop: 100, productsPerStop: 20 };
    expect(hireBreakEven(entries)).toEqual({ cost: 6200, perMonth: 78, perDay: 3.6 });
    expect(hireBreakEven({ ...entries, revenuePerStop: 20 }).perMonth).toBeNull();
  });
});

it("starts from the live numbers and follows an edit; a cleared entry shows a dash, never a zero", () => {
  render(<RouteCalculators data={data} />);
  expect(result("Fill a route", "Open stops, 4 weeks")).toBe("60");
  expect(result("Hire break-even", "Stops a month")).toBe("78");
  fireEvent.change(screen.getByLabelText("Stops a day"), { target: { value: "10" } });
  expect(result("Fill a route", "Open stops, 4 weeks")).toBe("20");
  fireEvent.change(screen.getByLabelText("Revenue a stop ($)"), { target: { value: "" } });
  expect(result("Hire break-even", "Stops a month")).toBe("—");
});

it("opens empty when the live numbers are missing", () => {
  render(<RouteCalculators data={{ errors: {}, routeFill: null, hireInputs: null }} />);
  expect(result("Fill a route", "Open stops, 4 weeks")).toBe("—");
  expect(screen.getByLabelText("Cost an hour ($)")).toHaveValue(null);
});
