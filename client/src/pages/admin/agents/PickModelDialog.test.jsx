// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CATALOG } from "./modelDraft.fixture";

vi.mock("../../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));

import { adminFetch } from "../../../utils/admin-fetch";
import PickModelDialog from "./PickModelDialog";

const target = { accepts: { providers: ["anthropic"], cap: "text", deep: false }, current: "m1", title: "SMS intent", subtitle: "Works out what a text asks for" };

afterEach(cleanup);
beforeEach(() => {
  adminFetch.mockReset();
});

describe("PickModelDialog", () => {
  it("lists what the lane can run today and refuses a pick the provider does not know", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.startsWith("/admin/agents/models/search")) return { newest: [{ provider: "anthropic", items: [{ id: "m9", label: "Claude Next", provider: "anthropic" }] }], unavailable: [] };
      if (path === "/admin/agents/models/probe") return { ok: false, reason: "not_found" };
      throw new Error(path);
    });
    const onPick = vi.fn();
    render(<PickModelDialog target={target} catalog={CATALOG} onClose={() => {}} onPick={onPick} />);
    // Same-provider catalog models minus the current one; GPT models are not offered.
    expect(screen.getByText("Claude Opus 5")).toBeInTheDocument();
    expect(screen.queryByText("GPT-5.6 Terra")).toBeNull();
    expect(await screen.findByText("Claude Next")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Use" })[0]);
    expect(await screen.findByRole("alert")).toHaveTextContent("the provider does not know this id");
    expect(onPick).not.toHaveBeenCalled();
  });

  it("drafts a pick flagged unverified when the provider check cannot run here", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.startsWith("/admin/agents/models/search")) return { newest: [], unavailable: [{ provider: "anthropic", reason: "no_key" }] };
      if (path === "/admin/agents/models/probe") return { ok: false, reason: "no_key" };
      throw new Error(path);
    });
    const onPick = vi.fn();
    render(<PickModelDialog target={target} catalog={CATALOG} onClose={() => {}} onPick={onPick} />);
    expect(await screen.findByText(/Not searched live: Anthropic \(no API key on this server\)/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Use" })[0]);
    await waitFor(() => expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "m2", unverified: true })));
  });

  // voice_relay's own accepts (model-switchboard.js: E(..., {catalogOnly:true})):
  // the runtime allowlist-checks the raw env against MODEL_CATALOG, so a
  // live-discovered id the picker offered here would be silently rejected
  // after the restart the owner thought would apply it.
  it("catalogOnly: never calls live search, offers only catalog models, and a query filters them locally", async () => {
    const catalogOnlyTarget = { ...target, accepts: { ...target.accepts, catalogOnly: true, allowedIds: ["m1", "m2"] } };
    const onPick = vi.fn();
    render(<PickModelDialog target={catalogOnlyTarget} catalog={CATALOG} onClose={() => {}} onPick={onPick} />);
    expect(await screen.findByText("Claude Opus 5")).toBeInTheDocument();
    // The reason is not printed above a list that has models in it. It comes with the no-match line.
    expect(screen.queryByText(/This lane runs only/)).toBeNull();
    expect(screen.queryByText("GPT-5.6 Terra")).toBeNull();
    fireEvent.change(screen.getByLabelText(/^(Search|Filter) /), { target: { value: "opus" } });
    expect(screen.getByText("Claude Opus 5")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^(Search|Filter) /), { target: { value: "nothing matches this" } });
    expect(screen.queryByText("Claude Opus 5")).toBeNull();
    expect(screen.getByText(/No model matches .*This lane runs only the models this server already knows\./)).toBeInTheDocument();
    // Never hit the live search endpoint, in browse mode or once typed.
    expect(adminFetch).not.toHaveBeenCalled();
  });

  // The tab merges ids discovered by an earlier live pick (another lane) into
  // `catalog`; a catalogOnly lane offers only the server's runtime allowlist.
  it("catalogOnly: a client-discovered id outside accepts.allowedIds is never offered", async () => {
    const catalogOnlyTarget = { ...target, accepts: { ...target.accepts, catalogOnly: true, allowedIds: ["m1", "m2"] } };
    const catalog = { ...CATALOG, m9: { label: "Claude Discovered 9", provider: "anthropic", caps: ["text"], status: "current" } };
    render(<PickModelDialog target={catalogOnlyTarget} catalog={catalog} onClose={() => {}} onPick={vi.fn()} />);
    expect(await screen.findByText("Claude Opus 5")).toBeInTheDocument();
    expect(screen.queryByText("Claude Discovered 9")).toBeNull();
    fireEvent.change(screen.getByLabelText(/^(Search|Filter) /), { target: { value: "discovered" } });
    expect(screen.queryByText("Claude Discovered 9")).toBeNull();
  });
});
