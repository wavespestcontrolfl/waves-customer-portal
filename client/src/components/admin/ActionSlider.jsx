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

// Every non-quiet action in a scrolling row gets one width, sized from the longest label,
// so short labels (Map, Call) do not render narrower than long ones. 1.1ch a letter: at 0.85 a label of wide letters
// (Renewed) outgrew the shared width.
function sharedWidth(shown) {
  const longest = Math.max(0, ...shown.filter((a) => !a.quiet && typeof a.label === "string").map((a) => a.label.length));
  return { minWidth: `max(88px, calc(${Math.round(longest * 11) / 10}ch + 32px))` };
}

export default function ActionSlider({ label, actions, className }) {
  const shown = actions.filter(Boolean);
  if (!shown.length) return null;
  const scrollable = shown.length > 2;
  const equal = scrollable ? sharedWidth(shown) : undefined;
  return (
    <div
      role="group"
      aria-label={label}
      onFocus={scrollable ? revealAction : undefined}
      className={cn("flex min-w-0 items-center gap-2", scrollable && "u-mobile-slider", className)}
    >
      {shown.map(({ key, label: text, quiet, style, ...button }) => (
        <Button
          key={key}
          variant={quiet ? "ghost" : "primary"}
          className={scrollable
            ? "shrink-0 whitespace-nowrap justify-center"
            : cn("min-w-0 [overflow-wrap:anywhere]", shown.length === 2 && "max-md:flex-1")}
          style={equal && !quiet ? { ...style, ...equal } : style}
          {...button}
        >
          {text}
        </Button>
      ))}
    </div>
  );
}
