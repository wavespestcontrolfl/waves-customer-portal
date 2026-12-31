// "Group 28 + 4A" reads "28 + 4A" (owner 2026-12-27). Only the text changes: the rotation checks read the saved value.
export const moaText = (moa) => String(moa || "").replace(/\bgroup\s+(?=\d)/gi, "");
