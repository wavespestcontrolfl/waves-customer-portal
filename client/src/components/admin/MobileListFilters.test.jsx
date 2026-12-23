// @vitest-environment jsdom
import React, { useState } from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import MobileListFilters from "./MobileListFilters";

afterEach(cleanup);

function Harness({ initialSearch = "", initialStatus = "all", disabled = false, onSearchSpy = vi.fn() }) {
  const [search, setSearch] = useState(initialSearch);
  const [status, setStatus] = useState(initialStatus);
  const activeFilterCount = status === "all" ? 0 : 1;

  return (
    <MobileListFilters
      searchLabel="Search reviews"
      search={search}
      onSearchChange={(next) => {
        onSearchSpy(next);
        setSearch(next);
      }}
      activeFilterCount={activeFilterCount}
      onClearFilters={() => setStatus("all")}
      disabled={disabled}
    >
      <label>
        Status
        <select aria-label="Review status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="all">All</option>
          <option value="pending">Pending</option>
        </select>
      </label>
    </MobileListFilters>
  );
}

describe("MobileListFilters", () => {
  it("places the face-marked search before filter disclosure and toggles the filter region", () => {
    render(<Harness />);
    const search = screen.getByRole("searchbox", { name: "Search reviews" });
    const toggle = screen.getByRole("button", { name: "Filters" });

    expect(search).not.toHaveAttribute("placeholder");
    expect(search.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(search.parentElement.querySelector('[data-icon="waves-face"]')).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).not.toHaveAttribute("aria-controls");
    expect(screen.queryByRole("region", { name: "Search reviews filters" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();

    fireEvent.click(toggle);
    const panel = screen.getByRole("region", { name: "Search reviews filters" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute("aria-controls", panel.id);
    expect(within(panel).getByLabelText("Review status")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "Search reviews filters" })).toBeNull();
  });

  it("shows active count and clears filters without clearing the typed search query", () => {
    const onSearchSpy = vi.fn();
    render(<Harness onSearchSpy={onSearchSpy} />);
    const search = screen.getByRole("searchbox", { name: "Search reviews" });
    fireEvent.change(search, { target: { value: "five star" } });
    expect(onSearchSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.change(screen.getByLabelText("Review status"), { target: { value: "pending" } });

    const toggle = screen.getByRole("button", { name: /Filters/ });
    expect(toggle).toHaveTextContent("1");
    const clear = screen.getByRole("button", { name: "Clear filters" });
    expect(clear).toHaveClass("bg-transparent");

    fireEvent.click(clear);
    expect(search).toHaveValue("five star");
    expect(onSearchSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Review status")).toHaveValue("all");
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("disables search, filter disclosure and clear button while disabled", () => {
    render(<Harness initialSearch="termite" initialStatus="pending" disabled />);
    expect(screen.getByRole("searchbox", { name: "Search reviews" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Filters/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeDisabled();
  });

  it("shows only the Filters button for a list with no text search", () => {
    const onClearFilters = vi.fn();
    render(
      <MobileListFilters searchLabel="Time entries" activeFilterCount={2} onClearFilters={onClearFilters}>
        <label>
          Tech
          <select aria-label="Tech filter" defaultValue="a">
            <option value="a">Sample Alpha</option>
          </select>
        </label>
      </MobileListFilters>,
    );

    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: /Filters/ });
    expect(toggle).toHaveTextContent("2");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(screen.getByRole("region", { name: "Time entries filters" })).getByLabelText("Tech filter")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(onClearFilters).toHaveBeenCalledTimes(1);
  });
});
