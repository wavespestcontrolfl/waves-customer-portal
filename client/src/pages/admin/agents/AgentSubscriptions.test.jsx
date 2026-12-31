// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));

import { adminFetch } from "../../../utils/admin-fetch";
import { clearLastLists } from "../../../lib/adminReadCache";
import AgentSubscriptionsTab from "./AgentSubscriptions";
import { apiCostWords, subscriptionWords } from "./agentHeadlines";

const SUB = { id: "s1", company: "openai", name: "ChatGPT", amount: 200, plan: null, account: null, due: "2035-07-07", state: "renews", last: "2035-06-07", charges: [{ day: "2035-06-07", amount: 200, card: "1234" }] };
const READ = {
  subscriptions: [SUB, { ...SUB, id: "s2", company: "gemini", name: "Google One", plan: "Ultra", account: "office@example.com", amount: 249.99, due: "2035-06-18", state: "due" }],
  stopped: [{ ...SUB, id: "s3", company: "anthropic", name: "Claude", state: "stopped", last: "2035-05-11" }],
  other: [{ company: "openai", name: "ChatGPT credits", amount: 40, last: "2035-06-10" }],
  api: null,
  credits: [
    { id: "c1", company: "anthropic", account: "office@example.com", plan: "Big", price: 200, left: 150.5, total: 200, expiresOn: "2035-07-03", notedOn: "2035-06-20", over: false },
    { id: "c2", company: "gemini", account: "office@example.com", plan: null, price: null, left: 80, total: null, expiresOn: null, notedOn: "2035-06-20", over: false },
    { id: "c3", company: "openai", account: "old@example.com", plan: "Pro", price: 100, left: 60, total: null, expiresOn: "2035-06-10", notedOn: "2035-06-01", over: true },
    { id: "c4", company: "openai", account: "bought@example.com", plan: null, price: null, left: 60, total: 100, expiresOn: "2035-06-11", notedOn: "2035-06-01", over: true },
  ],
};

beforeEach(() => { clearLastLists?.(); adminFetch.mockReset(); });
afterEach(cleanup);

describe("Agents subscriptions", () => {
  it("shows each plan with its account, price and day, and leaves out an API cost it does not have", async () => {
    adminFetch.mockResolvedValue(READ);
    render(<AgentSubscriptionsTab />);
    const monthly = within(await screen.findByRole("region", { name: "Every month" }));
    expect(monthly.getByRole("button", { name: /ChatGPT.*\$200.*Which account\?.*Renews Jul 7/ })).toBeInTheDocument();
    expect(monthly.getByRole("button", { name: /Google One Ultra.*\$249\.99.*office@example\.com.*Was due Jun 18/ })).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Not charged again" })).getByText("Last charged May 11")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "56% of the subscription cost goes to Google One" })).toBeInTheDocument();
    expect(screen.queryByText(/API cost/)).toBeNull();
  });

  it("saves the account and plan, then reads the list again", async () => {
    adminFetch.mockResolvedValue(READ);
    render(<AgentSubscriptionsTab />);
    fireEvent.click(await screen.findByRole("button", { name: /Which account\?.*Renews Jul 7/ }));
    fireEvent.change(screen.getByLabelText("Account"), { target: { value: "owner@example.com" } });
    fireEvent.change(screen.getByLabelText("Plan"), { target: { value: "Pro" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(adminFetch).toHaveBeenCalledWith("/admin/agents/subscriptions/s1", { method: "PUT", body: JSON.stringify({ plan: "Pro", account: "owner@example.com" }) });
    expect(adminFetch.mock.calls.filter(([, options]) => !options)).toHaveLength(2);
  });

  it("removes a subscription only after asking, and says its credit goes too", async () => {
    adminFetch.mockResolvedValue({ ...READ, subscriptions: [{ ...SUB, plan: "Pro", hasCredit: true }] });
    render(<AgentSubscriptionsTab />);
    fireEvent.click(await screen.findByRole("button", { name: /ChatGPT Pro/ }));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const ask = await screen.findByText("Remove ChatGPT Pro from this list? Its API credit goes too. This does not cancel the plan, and a new charge brings it back.");
    expect(adminFetch.mock.calls.some(([, options]) => options?.method === "DELETE")).toBe(false);
    fireEvent.click(within(ask.closest('[role="dialog"], [role="alertdialog"]')).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith("/admin/agents/subscriptions/s1", { method: "DELETE" }));
  });

  it("keeps what was typed when a save fails, and says whether it may have saved", async () => {
    adminFetch.mockResolvedValue(READ);
    render(<AgentSubscriptionsTab />);
    fireEvent.click(await screen.findByRole("button", { name: /Which account\?.*Renews Jul 7/ }));
    fireEvent.change(screen.getByLabelText("Account"), { target: { value: "typed" } });
    adminFetch.mockRejectedValueOnce(new Error("Failed to fetch"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("this may already be saved");
    expect(screen.getByLabelText("Account")).toHaveValue("typed");
  });

  it("shows the credit left with the day it was read, and no amount once its day has passed", async () => {
    adminFetch.mockResolvedValue(READ);
    render(<AgentSubscriptionsTab />);
    const credit = within(await screen.findByRole("region", { name: "API credit left" }));
    expect(credit.getByRole("button", { name: /Claude.*\$150\.50 of \$200.*office@example\.com.*Expires Jul 3.*As of Jun 20/ })).toBeInTheDocument();
    expect(credit.getByRole("button", { name: /Gemini.*\$80.*As of Jun 20$/ })).toBeInTheDocument();
    expect(credit.getByRole("button", { name: /ChatGPT.*Renewed Jun 10/ })).not.toHaveTextContent("$60");
    expect(credit.getByRole("button", { name: /bought@example\.com.*Expired Jun 11/ })).toBeInTheDocument();
  });

  it("adds, changes and deletes a credit, and asks before it deletes", async () => {
    adminFetch.mockResolvedValue(READ);
    render(<AgentSubscriptionsTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Add" }));
    fireEvent.change(screen.getByLabelText("Company"), { target: { value: "gemini" } });
    fireEvent.change(screen.getByLabelText("Account"), { target: { value: "new@example.com" } });
    fireEvent.change(screen.getByLabelText("Credit left"), { target: { value: "12.50" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(adminFetch).toHaveBeenCalledWith("/admin/agents/credits", { method: "POST", body: JSON.stringify({ company: "gemini", account: "new@example.com", left: "12.50", total: "", expiresOn: "", plan: "", price: "" }) });

    fireEvent.click(screen.getByRole("button", { name: /\$150\.50/ }));
    expect(screen.getByLabelText("Plan price")).toHaveValue("200");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(adminFetch.mock.calls.some(([, options]) => options?.method === "DELETE")).toBe(false);
    const ask = await screen.findByText("Delete this Claude credit for office@example.com?");
    fireEvent.click(within(ask.closest('[role="dialog"], [role="alertdialog"]')).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith("/admin/agents/credits/c1", { method: "DELETE" }));
  });

  it("opens the saved credit of a plan that has no charge in the books", async () => {
    adminFetch.mockResolvedValue({ ...READ, subscriptions: [{ ...SUB, id: "c1", company: "anthropic", name: "Claude", plan: "Big", account: "office@example.com", creditOnly: true, charges: [] }] });
    render(<AgentSubscriptionsTab />);
    fireEvent.click(await screen.findByRole("button", { name: /Claude Big/ }));
    expect(screen.getByLabelText("Credit left")).toHaveValue("150.5");
  });

  it("says a failed load once, with Retry", async () => {
    adminFetch.mockRejectedValue(Object.assign(new Error("no"), { status: 500 }));
    render(<AgentSubscriptionsTab />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Subscriptions did not load.");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("writes headlines from the chart's own numbers", () => {
    expect(subscriptionWords([{ name: "A", amount: 400 }, { name: "B", amount: 400 }, { name: "C", amount: 20 }])).toEqual({ say: "A and B cost the most, $400 each", sub: "Cost a month by company, $820 total" });
    expect(subscriptionWords([{ name: "A", amount: 20 }]).say).toBe("Every subscription is A");
    const api = { days: 30, usd: 10, creditUsd: 6, mainUsd: 4, unpricedCalls: 1, companies: [{ company: "x", usd: 8 }, { company: null, usd: 2 }] };
    expect(apiCostWords(api, () => "X")).toEqual({ say: "80% of the API cost goes to X", sub: "Estimated API cost by company, last 30 days, $10.00 total, $6.00 on free credit, $4.00 on the main key, 1 call not priced" });
  });
});
