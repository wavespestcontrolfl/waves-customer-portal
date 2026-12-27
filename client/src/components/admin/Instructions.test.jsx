// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { Instructions } from "./MixParts";

afterEach(cleanup);

it("keeps every instruction in view", () => {
  render(<Instructions tech={["Stay 25 ft from water.", "Apply it alone."]} customer={["Keep pets off until dry."]} />);
  for (const text of ["Stay 25 ft from water.", "Apply it alone.", "Tell the customer", "Keep pets off until dry."]) expect(screen.getByText(text)).toBeVisible();
  expect(document.querySelector("details")).toBeNull();
});
