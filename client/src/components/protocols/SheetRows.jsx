// admin-ui-standard: v1
import React from "react";
import { Card } from "../ui";

// A heading and its lines, one row each. No lines: nothing shows. `ordered` numbers them.
export default function SheetRows({ title, lines, ordered = false }) {
  const shown = lines.filter(Boolean);
  if (!shown.length) return null;
  const List = ordered ? "ol" : "ul";
  return (
    <section aria-label={title}>
      <h3 className="m-0 mb-2 text-18 font-medium text-zinc-900">{title}</h3>
      <Card>
        <List className="m-0 list-none p-0">
          {shown.map((line, i) => (
            <li key={i} className="flex gap-2 border-t border-hairline border-zinc-200 px-4 py-3 first:border-t-0">
              {ordered && <span className="u-nums shrink-0">{`${i + 1}.`}</span>}
              <div className="min-w-0 flex-1 break-words">{line}</div>
            </li>
          ))}
        </List>
      </Card>
    </section>
  );
}
