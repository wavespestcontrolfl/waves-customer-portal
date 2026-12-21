// A price is dollars and whole cents. The database keeps two decimals, so a finer price would be
// saved as another amount than the one typed: "0.004" as $0.00, past the server's rule that a fixed
// price is above zero.
const PRICE_FIELDS = ["base_price", "price_range_min", "price_range_max"];
const wholeCents = (value) => Number.isInteger(Math.round(Number(value) * 1e6) / 1e4);

export function assertWholeCents(fields) {
  const finer = PRICE_FIELDS.some((key) => fields[key] != null && fields[key] !== "" && !wholeCents(fields[key]));
  if (finer) throw new Error("Prices are in dollars and whole cents");
}
