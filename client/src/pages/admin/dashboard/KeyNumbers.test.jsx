// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { etDateString } from "../../../lib/timezone";
import KeyNumbers from "./KeyNumbers";
import { buildToday } from "./key-numbers";

afterEach(cleanup);
const feeds = (date) => ({ today: { date, completed: 8, total: 10 }, opsMetrics: { errors: {}, routeDays: { today: { date, perRouteDay: 936 } } } });
const values = feeds(etDateString());

describe("the Overview", () => {
  it("shows no count from an earlier day as today's", () => {
    expect(buildToday(values)).toEqual({ perTech: "$936", stops: { done: 8, total: 10 } });
    expect(buildToday(feeds("2026-01-05"))).toEqual({ perTech: "—", stops: null });
  });

  it("holds six cards and no list of what needs attention, which the bell carries", () => {
    render(<KeyNumbers values={values} errors={{}} />);
    for (const title of ["Revenue", "Services", "Recurring revenue", "Customers won", "Profit", "Cash"]) expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("offers a retry when a number could not be read, but not for a forecast the person may not see", () => {
    const onRetry = vi.fn();
    render(<KeyNumbers values={values} errors={{ capAlloc: new Error("x") }} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole("button", { name: /^retry$/i }));
    expect(onRetry).toHaveBeenCalled();
    cleanup();
    render(<KeyNumbers values={values} errors={{ cashForecast: Object.assign(new Error("no"), { status: 403 }) }} onRetry={onRetry} />);
    expect(screen.queryByRole("button", { name: /^retry$/i })).not.toBeInTheDocument();
  });
});
