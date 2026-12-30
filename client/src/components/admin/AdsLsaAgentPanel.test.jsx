// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import AdsLsaAgentPanel from "./AdsLsaAgentPanel";

afterEach(cleanup);

const spend = (over) => ({ level: "gap", callsToGo: 13, week: 300, weekNow: 300, bidding: "max_per_lead", wait: null, ...over });
const day = (date, over) => ({ date, problem: null, open: 31, mattOpen: 12, areas: ["Ranch", "University"], lines: null, spend: spend(), ...over });
const area = (name, over) => ({ area: name, leads: 3, costed: 3, spend: 168, customers: 2, firstSales: 350, ...over });
const agent = (over) => ({ mode: "shadow", mattOnly: false, days: [day("2027-01-05")], leads: null, ...over });
const value = (label) => screen.getByText(label).nextSibling.textContent;

it("shows nothing before the agent's first run, and one red line when it cannot be read", () => {
  const { container, rerender } = render(<AdsLsaAgentPanel agent={null} />);
  expect(container).toBeEmptyDOMElement();
  rerender(<AdsLsaAgentPanel agent={{ failed: true }} />);
  expect(screen.getByRole("alert")).toHaveTextContent("The Local Services agent did not load.");
});

it("says what the open places are worth and what it wants", () => {
  render(<AdsLsaAgentPanel agent={agent()} />);
  expect(screen.getByText("The open places are worth $300 a week of ads")).toBeInTheDocument();
  expect(screen.getByText("Watch only")).toBeInTheDocument();
  expect([value("Areas"), value("Services"), value("Bidding")]).toEqual(["Ranch, University", "All", "Max per lead"]);
  expect(screen.queryByText("Budget now")).toBeNull();
  expect(screen.queryByText("Raise needs")).toBeNull();
  expect(screen.queryByText("Changes")).toBeNull();
});

it("shows a raise next to the budget now, and what a raise still needs", () => {
  const { rerender } = render(<AdsLsaAgentPanel agent={agent({ days: [day("2027-02-15", { spend: spend({ week: 400, bidding: "maximize_leads" }), lines: ["Pest", "Lawn"] })], mattOnly: true })} />);
  expect(screen.getByText("Matt's open places are worth $400 a week of ads")).toBeInTheDocument();
  expect([value("Services"), value("Budget now"), value("Bidding")]).toEqual(["Pest, Lawn", "$300 a week", "Maximize leads"]);
  rerender(<AdsLsaAgentPanel agent={agent({ days: [day("2027-01-05", { spend: spend({ level: "big", wait: "calls" }) })] })} />);
  expect(value("Raise needs")).toBe("13 more paid calls");
});

it("a run that failed says why in red, today and on an earlier day", () => {
  render(<AdsLsaAgentPanel agent={agent({ days: [day("2027-01-04", { problem: "no answer" }), day("2027-01-05", { open: null, mattOpen: null, spend: null, areas: [], problem: "invalid_grant" })] })} />);
  expect(screen.getByRole("alert")).toHaveTextContent("invalid_grant");
  expect(screen.getByText("no answer")).toHaveClass("text-alert-fg");
  expect(screen.queryByText("Bidding")).toBeNull();
});

it("shows what each area cost and brought, and never a missing cost as $0", () => {
  const total = { leads: 4, costed: 3, customers: 2, spend: 168 };
  const { rerender } = render(<AdsLsaAgentPanel agent={agent({ leads: { total, areas: [area("Ranch"), area(null, { leads: 1, costed: 0, spend: 0, customers: 0, firstSales: 0 })] } })} />);
  expect(screen.getByText("2 of 4 paid leads became customers")).toBeInTheDocument();
  expect(screen.getByText("$168 · 3 leads · 2 customers · $350 first jobs")).toBeInTheDocument();
  expect(screen.getByText("Cost not in yet · 1 lead")).toBeInTheDocument();
  rerender(<AdsLsaAgentPanel agent={agent({ leads: { total: { ...total, costed: 4 }, areas: [] } })} />);
  expect(screen.getByText("2 of 4 paid leads became customers, $84 each")).toBeInTheDocument();
});

it("lists only the days the plan changed, newest first, and Load shows the rest", () => {
  const days = [day("2027-01-01"), day("2027-01-02", { open: 30 }), day("2027-01-03", { areas: ["Venice"] }), day("2027-01-04", { areas: ["Venice"], spend: spend({ week: 150 }), lines: ["Pest"] })];
  const { rerender } = render(<AdsLsaAgentPanel agent={agent({ days })} />);
  const list = screen.getByRole("heading", { name: "Changes" }).nextSibling;
  expect(list).toHaveTextContent(/^Jan 4Pest · \$150 a weekJan 3Venice$/);
  const many = Array.from({ length: 10 }, (_, i) => day(`2027-01-${String(i + 1).padStart(2, "0")}`, { areas: [`Area ${i}`] }));
  rerender(<AdsLsaAgentPanel agent={agent({ days: many })} />);
  expect(screen.queryByText("Area 2")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  expect(screen.getByText("Area 2")).toBeInTheDocument();
});
