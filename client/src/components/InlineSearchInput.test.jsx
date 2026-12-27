// @vitest-environment jsdom
import React, { createRef } from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InlineSearchInput } from "./InlineSearchInput";

afterEach(cleanup);

describe("InlineSearchInput", () => {
  it("renders a decorative Waves face with an accessible name and a gray hint, and forwards ref/onChange", () => {
    const ref = createRef();
    const onChange = vi.fn();
    const { container } = render(
      <InlineSearchInput ref={ref} aria-label="Search tips" value="" onChange={onChange} />,
    );

    const input = screen.getByRole("textbox", { name: "Search tips" });
    expect(ref.current).toBe(input);
    expect(input).toHaveAttribute("placeholder", "Search");
    expect(input.style.paddingLeft).toBe("40px");
    const icon = container.querySelector('[data-icon="waves-face"]');
    expect(icon).toBeInTheDocument();
    expect(icon).toHaveAttribute("aria-hidden", "true");

    fireEvent.focus(input);
    expect(input).toHaveAttribute("placeholder", "Search");
    fireEvent.blur(input);
    expect(input).toHaveAttribute("placeholder", "Search");

    fireEvent.change(input, { target: { value: "bifen" } });
    expect(onChange).toHaveBeenCalledOnce();
  });

  it("keeps a caller's own loading words at rest and while tapped", () => {
    render(<InlineSearchInput aria-label="Search tips" placeholder="Loading…" value="" onChange={() => {}} />);
    const input = screen.getByRole("textbox", { name: "Search tips" });
    expect(input).toHaveAttribute("placeholder", "Loading…");
    fireEvent.focus(input);
    expect(input).toHaveAttribute("placeholder", "Loading…");
  });

  it("drops the face and left padding when icon is false", () => {
    const { container } = render(
      <InlineSearchInput icon={false} aria-label="Discount code" value="" onChange={() => {}} />,
    );
    const input = screen.getByRole("textbox", { name: "Discount code" });
    expect(container.querySelector('[data-icon="waves-face"]')).toBeNull();
    expect(input.style.paddingLeft).toBe("");
  });
});
