// admin-ui-standard: v1
// The tile, titled card and short row that the SEO views share.
import { Card, CardBody, CardTitle, cn } from "../../../components/ui";
import { count } from "../../../lib/chartHeadlines";

export const facts = (...parts) => parts.filter(Boolean).join(" · ");
// "3 pages", or nothing when there are none.
export const some = (n, one, many = `${one}s`) => (Number(n) > 0 ? `${count(n)} ${Number(n) === 1 ? one : many}` : "");

// On a phone each table row is a stack of labels: a label with nothing beside it is left out.
export const CELL = "max-[1100px]:empty:!hidden";

// A count is colored only when there is something to act on.
export function SeoTile({ label, value, sub, tone, subTone }) {
  const number = typeof value === "number";
  return (
    <Card className="min-w-0 p-3 sm:p-4">
      <div className="text-14 text-ink-secondary">{label}</div>
      <div className={cn("text-22 font-semibold u-nums", (number ? value > 0 : value) && tone ? tone : "text-zinc-900")}>{number ? count(value) : value}</div>
      {sub && <div className={cn("text-14", subTone || "text-ink-secondary")}>{sub}</div>}
    </Card>
  );
}

const COLUMNS = { 2: "sm:grid-cols-2", 3: "sm:grid-cols-3", 4: "sm:grid-cols-4", 5: "sm:grid-cols-5", 6: "sm:grid-cols-6" };

// Two tiles to a row on a phone, one row on a desktop. `tiles` are SeoTile props; a tile with no value is left out.
export function SeoTiles({ tiles }) {
  const shown = tiles.filter((tile) => tile && tile.value != null);
  if (shown.length === 0) return null;
  return (
    <div className={cn("grid gap-2 sm:gap-3", shown.length > 1 && "grid-cols-2", COLUMNS[shown.length])}>
      {shown.map((tile) => <SeoTile key={tile.label} {...tile} />)}
    </div>
  );
}

export function SeoPanel({ title, children }) {
  return <Card className="min-w-0"><CardBody><CardTitle className="mb-2">{title}</CardTitle>{children}</CardBody></Card>;
}

export const SeoRows = ({ children }) => <ul className="m-0 list-none divide-y divide-x-0 divide-solid divide-zinc-200 p-0 text-14">{children}</ul>;

export const SeoNothing = ({ children }) => <Card className="p-8 text-center text-ink-secondary">{children}</Card>;
