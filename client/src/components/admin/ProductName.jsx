import React, { createContext, useContext } from "react";
import { ProductPhotoById } from "../ProductPhoto";
import { fieldName } from "../../lib/field-names";

// Opens a product's sheet over the stop's screen; null where there is none to open.
export const OpenProductContext = createContext(null);
// Gives the Order button of a product; null where nothing can be ordered.
export const OrderProductContext = createContext(null);

// A stock problem in words, or null. Never an amount: an amount on a row is the dose.
export function stockProblem(product) {
  if (product.onHand != null && Number(product.onHand) <= 0) return "Out of stock";
  return product.short || product.lowStock ? "Low stock" : null;
}

const LINK = { minHeight: 44, padding: 0, border: "none", background: "transparent", font: "inherit", fontWeight: 500, textAlign: "left", color: "var(--waves-ocean)", cursor: "pointer" };

// A product on a stop's row: its photo and short name, which opens the product, then a stock problem with its Order button.
export default function ProductName({ product }) {
  const open = useContext(OpenProductContext);
  const order = useContext(OrderProductContext);
  const stock = stockProblem(product);
  const name = fieldName(product.name);
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
      <ProductPhotoById productId={product.id} size={40} />
      <span>
        {open ? <button type="button" className="u-focus-ring" style={LINK} onClick={() => open(product)}>{name}</button> : name}
        {stock && (
          <span style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, marginBottom: 8, color: "var(--mix-red)", fontWeight: 400 }}>
            {stock}
            {product.order && order?.(product)}
          </span>
        )}
      </span>
    </span>
  );
}
