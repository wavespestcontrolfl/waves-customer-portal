// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import AlreadyCountedDialog from "./AlreadyCountedDialog";

it("keeps a failed stock choice visible inside the warning until the error clears", () => {
  const props = { request: { productName: "Sample product" }, message: "An invoice already added this stock." };
  const { rerender } = render(<AlreadyCountedDialog {...props} error="Could not save. Try again." />);
  const dialog = within(screen.getByRole("dialog", { name: "Stock already counted" }));
  expect(dialog.getByRole("alert")).toHaveTextContent("Could not save. Try again.");
  rerender(<AlreadyCountedDialog {...props} />);
  expect(dialog.queryByRole("alert")).not.toBeInTheDocument();
  expect(dialog.getByText(props.message)).toBeVisible();
});
