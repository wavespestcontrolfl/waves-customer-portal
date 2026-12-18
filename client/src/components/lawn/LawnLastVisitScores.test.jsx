// @vitest-environment jsdom
import React from "react";
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import LawnLastVisitScores from "./LawnLastVisitScores";

describe("LawnLastVisitScores", () => {
  it("renders previous visit scores and photo thumbnails with a tap-to-zoom lightbox", () => {
    render(
      <LawnLastVisitScores
        lastVisit={{
          date: "2026-11-12",
          overall: 81,
          scores: {
            turf_density: 84,
            weed_suppression: 76,
            color_health: 85,
            stress_damage: 79,
          },
        }}
        photos={[
          { id: "p1", url: "https://example.test/front.jpg", label: "Front lawn", date: "2026-11-12" },
          { id: "p2", url: "https://example.test/closeup.jpg", label: "Close-up", date: "2026-11-12" },
        ]}
      />
    );

    expect(screen.getByTestId("lawn-last-visit-overall").textContent).toBe("81/100");
    expect(screen.getByTestId("lawn-last-visit-photos")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Zoom previous visit Front lawn/i }));
    const dialog = screen.getByRole("dialog", { name: /Previous visit Front lawn/i });
    expect(dialog).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Close$/i }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders null when neither scores nor photos are provided", () => {
    const { container } = render(<LawnLastVisitScores lastVisit={undefined} photos={[]} />);
    expect(container.firstChild).toBeNull();
  });
});
