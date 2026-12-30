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
};

beforeEach(() => { clearLastLists?.(); adminFetch.mockReset(); });
afterEach(cleanup);

describe("Agents subscriptions", () => {
  it("shows each plan with its account, price and day, and leaves out an API cost it does not have", async () => {
    adminFetch.mockResolvedValue(READ);
    render(<AgentSubscriptionsTab />);
    const monthly = within(await screen.findByRole("region", { name: "Every month" }));
    expect(monthly.getByRole("button", { name: /ChatGPT.*Which account\?.*\$200.*Renews Jul 7/ })).toBeInTheDocument();
    expect(monthly.getByRole("button", { name: /Google One Ultra.*office@example\.com.*\$249\.99.*Was due Jun 18/ })).toBeInTheDocument();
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

  it("keeps what was typed when a save fails, and says whether it may have saved", async () => {
    adminFetch.mockResolvedValue(READ);
    render(<AgentSubscriptionsTab />);
    fireEvent.click(await screen.findByRole("button", { name: /Which account\?.*Renews Jul 7/ }));
    fireEvent.change(screen.getByLabelText("Account"), { target: { value: "typed" } });
    adminFetch.mockRejectedValueOnce(new Error("Failed to fetch"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("this may not have saved");
    expect(screen.getByLabelText("Account")).toHaveValue("typed");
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
