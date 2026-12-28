// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixture from "./real-margins.fixture.json";

const adminFetch = vi.fn();
vi.mock("../../lib/adminFetch", () => ({ adminFetch: (...args) => adminFetch(...args) }));
vi.mock("../../components/ProductPhoto", () => ({ BesideProductPhoto: ({ children }) => <span>{children}</span> }));

import RealMargins from "./RealMargins";

const answer = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });
const show = () => render(<MemoryRouter><RealMargins /></MemoryRouter>);

afterEach(cleanup);
beforeEach(() => { adminFetch.mockReset(); adminFetch.mockImplementation(() => answer(fixture)); });

it("shows both margins and what makes them unsure on the closed row", async () => {
  show();
  const list = within(await screen.findByRole("group", { name: "Margin before office" }));
  const pest = list.getByRole("button", { name: /^Pest/ });
  expect(pest).toHaveTextContent("82%68%");
  expect(pest).toHaveTextContent("6 of 40 visits list no products");
  expect(pest).toHaveTextContent("2 of 40 visits have no time");
  expect(list.getByRole("button", { name: /^Mosquito/ })).toHaveTextContent("Too few visits to judge");
  expect(list.getByText("No data yet")).toBeInTheDocument();
  expect(list.getAllByRole("button").map((button) => button.textContent.match(/^[A-Z][a-z]+/)[0])).toEqual(["Pest", "Lawn", "Mosquito"]);
});

it("ranks no service that a third of its visits list no products for, and marks only that in red", async () => {
  const services = fixture.services.map((service) => (service.key === "pest" ? { ...service, noProducts: 14 } : service));
  adminFetch.mockImplementation(() => answer({ ...fixture, services }));
  show();
  expect(await screen.findByText("14 of 40 visits list no products")).toHaveClass("text-alert-fg");
  expect(screen.getByText("2 of 40 visits have no time")).not.toHaveClass("text-alert-fg");
  expect(screen.queryByText(/an hour, lawn/)).not.toBeInTheDocument();
});

it("ranks only services with enough visits and takes the office bills off one month", async () => {
  show();
  expect(await screen.findByText("Pest keeps $91 an hour, lawn $72")).toBeInTheDocument();
  expect(screen.getByText("November kept $1,600 after office bills")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("opens a service to its costs, months and products, each linked to its own item", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: /^Lawn/ }));
  expect(screen.getByText("10 hours on the job")).toBeInTheDocument();
  expect(screen.getByText("5 hours and miles, 15 of 20 trips tracked")).toBeInTheDocument();
  expect(screen.getByText("November")).toBeInTheDocument();
  expect(screen.getByText("$30.00 for 50 lb, was $28.50, checked Dec 2")).toBeInTheDocument();
  expect(screen.getByText("No price")).toBeInTheDocument();
  expect(screen.getByText("4 of 10 uses had no price")).toHaveClass("text-alert-fg");
  expect(screen.getByRole("link", { name: /Sample spray/ })).toHaveAttribute("href", "/admin/inventory?tab=products&productId=sample-spray");
  expect(screen.getByRole("link", { name: "SOP" })).toHaveAttribute("href", "/admin/dispatch?tab=protocols&view=lawn");
  expect(screen.getByRole("link", { name: "Price match" })).toHaveAttribute("href", "/admin/inventory?tab=price-match");
});

it("says when the services do not add up to the job costs", async () => {
  adminFetch.mockImplementation(() => answer({ ...fixture, reconciled: false }));
  show();
  expect(await screen.findByText("These services do not add up to the job costs.")).toBeInTheDocument();
});

it("says a failed read and reads again on Retry", async () => {
  adminFetch.mockImplementationOnce(() => answer({ error: "no" }, false));
  show();
  expect(await screen.findByText("The margins did not load.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("group", { name: "Margin before office" })).toBeInTheDocument();
  expect(screen.queryByText("The margins did not load.")).not.toBeInTheDocument();
});

it("reads twelve months when asked", async () => {
  show();
  await screen.findByRole("group", { name: "Margin before office" });
  fireEvent.change(screen.getByLabelText("Time"), { target: { value: "12" } });
  expect(adminFetch).toHaveBeenLastCalledWith("/admin/job-costs/margins?months=12");
});
