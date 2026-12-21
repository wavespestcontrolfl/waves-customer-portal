// admin-ui-standard: v1
// Three or more available actions scroll in one row. A pair shares the phone width.
// A `quiet` action (delete) is a plain text button that opens its own confirm step.
import React from "react";
import { Button, cn } from "../ui";

// A partly visible button can take keyboard focus without the browser revealing its label.
function revealAction(event) {
  if (event.target.matches(":focus-visible")) {
    event.target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
}

export default function ActionSlider({ label, actions, className }) {
  const shown = actions.filter(Boolean);
  if (!shown.length) return null;
  const scrollable = shown.length > 2;
  return (
    <div
      role="group"
      aria-label={label}
      onFocus={scrollable ? revealAction : undefined}
      className={cn("flex min-w-0 items-center gap-2", scrollable && "u-mobile-slider", className)}
    >
      {shown.map(({ key, label: text, quiet, ...button }) => (
        <Button
          key={key}
          variant={quiet ? "ghost" : "primary"}
          className={scrollable
            ? "shrink-0 whitespace-nowrap"
            : cn("min-w-0 [overflow-wrap:anywhere]", shown.length === 2 && "max-md:flex-1")}
          {...button}
        >
          {text}
        </Button>
      ))}
    </div>
  );
}
