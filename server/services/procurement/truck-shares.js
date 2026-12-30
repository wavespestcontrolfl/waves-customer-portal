/**
 * Who gets the stock there is, for the weekly buy list (weekly-buy-list.js planGroups). `needs`: one { key, pid, product, need }
 * per list and product, the list served first being first. Each answer goes on its need as
 * { take, onHand, truck, move }: what it covers, what to call "on hand", whose truck that is, and what another truck could give.
 * With two trucks also { onOrder, noTruck, companyNeed }: its own part of what is on order and of the
 * stock no truck was named for, and what every list needs of the product.
 */
const exact = (n) => Number(Number(n).toPrecision(12));

/** One count for the company, given out in order. */
function shareCompany(needs) {
  const left = new Map();
  for (const need of needs) {
    const { pid, product } = need;
    if (!left.has(pid)) left.set(pid, Math.max(0, product.onHand ?? 0) + product.onOrder);
    Object.assign(need, { onHand: Math.max(0, product.onHand ?? 0), onOrder: product.onOrder });
    need.take = Math.min(left.get(pid), need.need);
    left.set(pid, exact(left.get(pid) - need.take));
  }
}

/**
 * Two trucks (owner 2026-12-30): each list takes from its own truck first. What is on order, and stock nobody has said which
 * truck got (as far as the total has it over what the trucks were counted at, which may be that same delivery), then goes out
 * once, in order. A list with no truck takes what the trucks have over. What a truck has over is
 * offered to a list that is still short, never promised twice, and less what a truck below zero used that it did not have,
 * as far as the company's count shows it gone. `splits`: truck-split.js splitOf().
 */
function shareTrucks(needs, splits) {
  const loose = ({ onHand }, { trucks, unnamed }) => Math.min(unnamed, Math.max(0, trucks.reduce((left, { amount }) => exact(left - (amount ?? 0)), onHand ?? 0)));
  const sum = (amounts) => amounts.reduce((total, amount) => exact(total + amount), 0);
  const owedOf = ({ onHand }, { trucks }) => Math.min(sum(trucks.map(({ raw }) => Math.max(0, -(raw ?? 0)))), Math.max(0, exact(sum(trucks.map(({ amount }) => amount ?? 0)) - (onHand ?? 0))));
  const stock = new Map(needs.map(({ pid, product }) => [pid, {
    noTruck: { left: loose(product, splits.get(pid)) }, onOrder: { left: product.onOrder },
    owed: owedOf(product, splits.get(pid)),
    trucks: splits.get(pid).trucks.map(({ technicianId, name, amount }) => ({ technicianId, name, left: amount ?? 0 })),
  }]));
  const draw = (need, from) => {
    const taken = Math.min(from.left, exact(need.need - need.take));
    from.left = exact(from.left - taken);
    need.take = exact(need.take + taken);
    return taken;
  };
  const ownOf = (need) => stock.get(need.pid).trucks.filter(({ technicianId }) => technicianId === need.key);
  const companyNeed = new Map();
  for (const { pid, need } of needs) companyNeed.set(pid, exact((companyNeed.get(pid) || 0) + need));
  for (const need of needs) {
    const [own = { left: 0 }] = ownOf(need);
    Object.assign(need, { take: 0, onHand: own.left, truck: own.name ?? null, companyNeed: companyNeed.get(need.pid) });
    draw(need, own);
  }
  for (const { owed, trucks } of stock.values()) {
    let rest = owed;
    for (const truck of trucks) {
      const taken = Math.min(truck.left, rest);
      truck.left = exact(truck.left - taken);
      rest = exact(rest - taken);
    }
  }
  for (const need of needs) for (const part of ['noTruck', 'onOrder']) need[part] = draw(need, stock.get(need.pid)[part]);
  for (const need of needs.filter(({ truck }) => !truck)) {
    const { trucks } = stock.get(need.pid);
    need.onHand = trucks.reduce((sum, { left }) => exact(sum + left), 0);
    for (const truck of trucks) draw(need, truck);
  }
  for (const need of needs.filter(({ truck, need: all, take }) => truck && exact(all - take) > 0)) {
    const [from] = [...stock.get(need.pid).trucks].sort((a, b) => b.left - a.left);
    if (!(from.left > 0)) continue;
    need.move = { from: from.name, spare: from.left, quantity: Math.min(exact(need.need - need.take), from.left) };
    from.left = exact(from.left - need.move.quantity);
  }
}

module.exports = { shareCompany, shareTrucks };
