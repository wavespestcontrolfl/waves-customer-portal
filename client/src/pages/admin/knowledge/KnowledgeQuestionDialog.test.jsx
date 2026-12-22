// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminFetch } from "../../../utils/admin-fetch";
import KnowledgeQuestionDialog from "./KnowledgeQuestionDialog";

vi.mock("../../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));

async function ask(answer) {
  adminFetch.mockResolvedValue(answer);
  render(<KnowledgeQuestionDialog open onClose={vi.fn()} />);
  fireEvent.change(screen.getByRole("textbox", { name: "Question" }), { target: { value: "How do we treat chinch bugs?" } });
  fireEvent.click(screen.getByRole("button", { name: "Ask" }));
  return within(await screen.findByRole("region", { name: "Answer" }));
}

describe("Ask the knowledge base", () => {
  beforeEach(() => adminFetch.mockReset());
  afterEach(cleanup);

  it("shows the answer formatted like an article, not with its Markdown marks", async () => {
    const answer = await ask({
      answer: "# Chinch bugs\n\nTreat **at the first sign** of damage.\n\n- Check the thatch\n- Spot treat",
      articleTitles: [{ title: "Chinch bug can count" }],
    });

    expect(answer.getByRole("heading", { name: "Chinch bugs" })).toBeInTheDocument();
    expect(answer.getByText("at the first sign").tagName).toBe("STRONG");
    expect(answer.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Check the thatch", "Spot treat"]);
    expect(answer.queryByText(/\*\*|^# /)).toBeNull();
    expect(answer.getByText("Sources: Chinch bug can count")).toBeInTheDocument();
    expect(adminFetch).toHaveBeenCalledWith("/admin/knowledge/query", expect.objectContaining({ method: "POST" }));
  });

  it("keeps the question box blank, with Ask beside it", () => {
    render(<KnowledgeQuestionDialog open onClose={vi.fn()} />);
    const box = screen.getByRole("textbox", { name: "Question" });

    expect(box).not.toHaveAttribute("placeholder");
    const form = box.closest("form");
    expect(form.className).toMatch(/\bflex\b/);
    expect(within(form).getByRole("button", { name: "Ask" })).toBeDisabled();
  });

  // "Good" and "Incomplete" were always greyed out, and "File into wiki" waited
  // for an id the server never sent: none of the three ever worked.
  it("offers no rating or filing buttons under an answer", async () => {
    const answer = await ask({ answer: "Plain answer.", queryId: "q-1" });

    expect(answer.getByText("Plain answer.")).toBeInTheDocument();
    expect(answer.queryAllByRole("button")).toEqual([]);
    for (const name of ["Good", "Incomplete", "File into wiki"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.queryByText(/Filing into the wiki/)).toBeNull();
    expect(adminFetch).toHaveBeenCalledTimes(1);
  });
});
