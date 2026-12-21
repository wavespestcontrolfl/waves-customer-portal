import React from "react";
import { Button } from "./ui/Button";
import { ZERO_CHEM_BYPASS_LABEL, ZERO_CHEM_PROMPT_MESSAGE } from "../lib/closeout-zero-chem-prompt";

export default function ZeroChemPromptBanner({ open, onConfirmNoneUsed, disabled = false, compact = false }) {
  if (!open) return null;
  return (
    <div
      role="alert"
      data-testid="zero-chem-closeout-prompt"
      style={{
        background: "var(--tech-warn-bg, var(--waves-tint-warn-bg, transparent))",
        borderColor: "var(--tech-warn-line, var(--waves-tint-warn-border, currentColor))",
        color: "var(--tech-warn-text, var(--waves-tint-warn-ink, inherit))",
      }}
      className={`box-border flex w-full max-w-full flex-col gap-2 rounded-md border border-solid text-14 font-medium ${compact ? "px-3 py-2" : "mb-2 p-3"}`}
    >
      <div className="[overflow-wrap:anywhere]">{ZERO_CHEM_PROMPT_MESSAGE}</div>
      <Button
        variant="ghost"
        density="touch"
        className="w-full whitespace-normal !text-inherit hover:!bg-transparent hover:underline [overflow-wrap:anywhere]"
        onClick={onConfirmNoneUsed}
        disabled={disabled}
      >
        {ZERO_CHEM_BYPASS_LABEL}
      </Button>
    </div>
  );
}
