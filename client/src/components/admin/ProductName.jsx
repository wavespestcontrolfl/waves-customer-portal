import React, { createContext, useContext } from "react";
import { ProductPhotoById } from "../ProductPhoto";
import { fieldName } from "../../lib/field-names";
import { measureWith } from "../../lib/measure-with";

// Opens a product's sheet over the stop's screen; null where there is none to open.
export const OpenProductContext = createContext(null);
// Gives the Order button of a product; null where nothing can be ordered.
export const OrderProductContext = createContext(null);

// A stock problem in words, or null. Never an amount: an amount on a row is the dose.
export function stockProblem(product) {
  if (product.onHand != null && Number(product.onHand) <= 0) return "Out of stock";
  return product.short || product.lowStock ? "Low stock" : null;
}

const LINK = { minHeight: 32, padding: 0, border: "none", background: "transparent", font: "inherit", fontWeight: 500, textAlign: "left", color: "var(--waves-ocean)", cursor: "pointer" };

// A product on a stop's row: its photo and short name, which opens the product, with `amount` under it in words that say what
// to do with it ("Add 0.2 fl oz"), and what to measure a tank amount with. Its Order button takes the right corner, low on
// stock or not, with a stock problem in words beside it (owner 2026-12-26).
export default function ProductName({ product, amount = null }) {
  const open = useContext(OpenProductContext);
  const order = useContext(OrderProductContext);
  const stock = stockProblem(product);
  const button = product.order && order?.(product);
  const name = fieldName(product.name);
  const measure = /^Add /.test(amount || "") && measureWith(product.name, amount);
  return (
    <span style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
      <ProductPhotoById productId={product.id} size={40} />
      {/* A long name wraps beside its picture, not under it. */}
      <span style={{ flex: "1 1 110px", minWidth: 0 }}>
        <span style={{ display: "block", fontWeight: 500 }}>{open ? <button type="button" className="u-focus-ring" style={LINK} onClick={() => open(product)}>{name}</button> : name}</span>
        {amount && <span data-amount style={{ display: "block", fontWeight: 600 }}>{amount}</span>}
        {measure && <span style={{ display: "block", fontSize: 14, color: "var(--mix-muted)" }}>{`Measure with: ${measure}`}</span>}
      </span>
      {(stock || button) && (
        <span style={{ display: "flex", alignItems: "center", gap: 10, marginLeft: "auto", fontSize: 14, fontWeight: 400 }}>
          {stock && <span style={{ color: "var(--mix-red)" }}>{stock}</span>}
          {button}
        </span>
      )}
    </span>
  );
}
