// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import CashRunwayCard from "./CashRunwayCard";

afterEach(cleanup);
const show = (months_of_cash) => render(
  <MemoryRouter><CashRunwayCard data={{ opening: { bank_usd: 9000, card_owed_usd: 0 }, months_of_cash }} /></MemoryRouter>,
);

it("shows the months of cash, with the planned hire only when one is planned", () => {
  show({ months: 2, with_hire: 1.4 });
  expect(screen.getByText("2.0")).toBeInTheDocument();
  expect(screen.getByText("1.4 with the planned hire")).toBeInTheDocument();
  cleanup();
  show({ months: 2, with_hire: null });
  expect(screen.queryByText(/planned hire/)).toBeNull();
});

it("shows a dash when the balances are not fully known", () => {
  show(null);
  expect(screen.getByText("balances not fully known")).toBeInTheDocument();
});
