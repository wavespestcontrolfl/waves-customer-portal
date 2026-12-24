// admin-ui-standard: v1
import { cn } from "../ui";
import { delay } from "./exhibits";

// One dot for each thing counted, grouped by what happened to it.
export function DotGroups({ groups }) {
  const total = groups.reduce((sum, group) => sum + group.amount, 0);
  return (
    <ul className="m-0 list-none space-y-4 p-0">
      {groups.map((group, g) => {
        const before = groups.slice(0, g).reduce((sum, item) => sum + item.amount, 0);
        return (
          <li key={group.label} className="flex items-start gap-3">
            <span className="w-24 shrink-0 text-14 text-ink-primary">{group.label}</span>
            <span aria-hidden="true" className={cn("grid max-w-64 flex-1 gap-1", total > 100 ? "grid-cols-[repeat(20,minmax(0,1fr))]" : "grid-cols-10")}>
              {Array.from({ length: group.amount }, (_, i) => (
                <span key={i} className="waves-chart-pop aspect-square rounded-full" style={{ background: group.color, ...delay(before + i, total) }} />
              ))}
            </span>
            <strong className="u-nums w-10 shrink-0 text-right text-18 leading-tight text-ink-primary">{group.amount}</strong>
          </li>
        );
      })}
    </ul>
  );
}
