// admin-ui-standard: v1
// One row of yellow actions for a record (owner 2026-12-19): it swipes sideways on a phone and wraps on a desktop.
// A `quiet` action (delete) is a plain text button that opens its own confirm step.
import React from "react";
import { Button, cn } from "../ui";

export default function ActionSlider({ label, actions, className }) {
  const shown = actions.filter(Boolean);
  if (!shown.length) return null;
  return (
    <div role="group" aria-label={label} className={cn("flex md:flex-wrap items-center gap-2 u-mobile-slider", className)}>
      {shown.map(({ key, label: text, quiet, ...button }) => (
        <Button key={key} variant={quiet ? "ghost" : "primary"} className="shrink-0 whitespace-nowrap" {...button}>
          {text}
        </Button>
      ))}
    </div>
  );
}
