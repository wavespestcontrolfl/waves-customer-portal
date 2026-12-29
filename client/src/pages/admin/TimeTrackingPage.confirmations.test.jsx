// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApprovalsTab } from "./staff/ApprovalsTab";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

const weekStart = "2026-10-19";
const button = (name) => screen.findByRole("button", { name });

afterEach(() => {
  _resetAdminReadCacheForTests();
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function setup(status = "pending") {
  localStorage.setItem("waves_admin_token", "sample");
  const tech = {
    technician_id: "tech-1", tech_name: "Field Tech", status, review_token: "tok",
    total_shift_minutes: 480, regular_minutes: 480, job_count: 1,
  };
  const shift = {
    id: "shift-1", entry_type: "shift", approval_status: "pending",
    clock_in: "2026-10-20T11:30:00Z", clock_out: "2026-10-20T21:05:00Z",
  };
  const posts = [];
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const { pathname } = new URL(url, "http://localhost");
    if (options.method === "POST") {
      posts.push([pathname, JSON.parse(options.body)]);
      return new Response(JSON.stringify({ approved: 1 }));
    }
    if (pathname.endsWith("/daily")) return new Response("[]");
    return new Response(JSON.stringify(pathname.endsWith("/week-detail")
      ? { dailies: [], entries: [shift] } : { techs: [tech] }));
  }));
  const showToast = vi.fn();
  const view = render(<ApprovalsTab showToast={showToast} weekStartParam={weekStart} />);
  return { posts, switchWeek: () => view.rerender(<ApprovalsTab showToast={showToast} weekStartParam="2026-10-26" />) };
}

async function askToApprove() {
  fireEvent.click(await screen.findByRole("checkbox", { name: /Select Field Tech/ }));
  fireEvent.click(await button("Approve 1 selected"));
}

it("cancels without a write, then approves only the selected week with its review token", async () => {
  const { posts } = setup();
  await askToApprove();
  fireEvent.click(await button("Cancel"));
  expect(posts).toEqual([]);
  fireEvent.click(await button("Approve 1 selected"));
  fireEvent.click(await button("Approve selected"));
  await waitFor(() => expect(posts).toEqual([["/api/admin/timesheets/bulk-approve", {
    technicianIds: ["tech-1"], weekStart, reviewTokens: { "tech-1": "tok" },
  }]]));
});

it("does not approve the old week after following a different week link", async () => {
  const { posts, switchWeek } = setup();
  await askToApprove();
  const approve = await button("Approve selected");
  switchWeek();
  fireEvent.click(approve);
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(posts).toEqual([]);
});

it.each([
  ["approved", "Unlock week", "unlock", { technicianId: "tech-1", weekStart, reviewToken: "tok" }],
  ["pending", "Dispute entry", "dispute", { entryId: "shift-1" }],
])("requires a reason for an action on a %s week", async (status, label, action, payload) => {
  const { posts } = setup(status);
  if (status === "approved") fireEvent.click(await button("Unlock"));
  else {
    fireEvent.click(await button("Details"));
    fireEvent.click(await button(/Dispute shift/));
  }
  const submit = await button(label);
  const input = screen.getByRole("textbox", { name: "Reason" });
  fireEvent.change(input, { target: { value: " " } });
  expect(submit).toBeDisabled();
  expect(posts).toEqual([]);
  fireEvent.change(input, { target: { value: "  Missing time  " } });
  fireEvent.click(submit);
  await waitFor(() => expect(posts).toEqual([[`/api/admin/timesheets/${action}`, { ...payload, reason: "Missing time" }]]));
});
