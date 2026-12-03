import React from "react";
import { ZERO_CHEM_BYPASS_LABEL, ZERO_CHEM_PROMPT_MESSAGE } from "../lib/closeout-zero-chem-prompt";

export default function ZeroChemPromptBanner({ open, onConfirmNoneUsed, disabled = false, compact = false }) {
  if (!open) return null;
  return (
    <div
      role="alert"
      data-testid="zero-chem-closeout-prompt"
      style={{
        boxSizing: "border-box",
        width: "100%",
        maxWidth: "100%",
        background: "#f4f4f5",
        border: "1px solid #d4d4d8",
        borderRadius: 10,
        padding: compact ? "10px 12px" : "12px 14px",
        marginBottom: compact ? 0 : 8,
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ fontSize: 14, color: "#18181b", lineHeight: 1.4, fontWeight: 500, overflowWrap: "break-word" }}>
        {ZERO_CHEM_PROMPT_MESSAGE}
      </div>
      <div>
        <button
          type="button"
          onClick={onConfirmNoneUsed}
          disabled={disabled}
          style={{
            boxSizing: "border-box",
            maxWidth: "100%",
            background: "#ffffff",
            color: "#18181b",
            border: "1px solid #a1a1aa",
            borderRadius: 999,
            minHeight: 44,
            padding: "8px 16px",
            fontSize: 14,
            fontWeight: 500,
            cursor: disabled ? "not-allowed" : "pointer",
            opacity: disabled ? 0.5 : 1,
          }}
        >
          {ZERO_CHEM_BYPASS_LABEL}
        </button>
      </div>
    </div>
  );
}
