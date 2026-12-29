// admin-ui-standard: v1
import { cn } from "../ui";

// No card on file (owner 2026-12-29): one red crossed-out card, the same on every schedule view. It shows only when
// nothing is saved, so a customer with a card has no mark. `onFill` gives it a tile on a coloured visit block.
export default function NoCardMark({ show, size = 24, onFill = false }) {
  if (!show) return null;
  return (
    <span role="img" aria-label="No card on file" title="No card on file"
      className={cn("inline-flex shrink-0 items-center justify-center align-middle text-[color:var(--waves-ring-alert)]", onFill && "!rounded-[4px] bg-[var(--surface-primary)] px-0.5")}>
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2" y="5" width="20" height="14" rx="2" />
        <path d="M2 10h20" />
        <path d="M3 3l18 18" />
      </svg>
    </span>
  );
}
