// The estimate a new appointment is booked from. The $75 same-day fee (owner 2026-12-24) belongs to the estimate and its one
// day, so a line that came with it gives it up when its estimate is taken off: without the link nothing would say the price
// still holds the fee, and the visit could be booked on any day with it. A price staff typed stays as typed.
import { useEffect, useState } from 'react';

const cents = (value) => Math.round(Number(value) * 100);

export function withoutUnlinkedFee(lines, estimateId) {
  const unlinked = (line) => line.sameDayFee > 0 && String(line.sourceEstimateId) !== String(estimateId ?? '');
  if (!lines.some(unlinked)) return lines;
  return lines.map((line) => {
    if (!unlinked(line)) return line;
    const { sameDayFee, ...rest } = line;
    if (line.price === '' || cents(line.price) !== cents(line.base_price)) return rest;
    const price = (cents(line.price) - cents(sameDayFee)) / 100;
    return { ...rest, price: String(price), priceMin: price, priceMax: price, base_price: price };
  });
}

export function useLinkedEstimate(setServices) {
  const [estimate, setEstimate] = useState(null);
  useEffect(() => { setServices((lines) => withoutUnlinkedFee(lines, estimate?.id)); }, [estimate?.id, setServices]);
  return [estimate, setEstimate];
}
