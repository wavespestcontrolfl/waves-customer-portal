import React, { createContext, useContext } from "react";
import { ProductPhotoById } from "../ProductPhoto";
import { fieldName } from "../../lib/field-names";

// Opens a product's sheet over the stop's screen; null where there is none to open.
export const OpenProductContext = createContext(null);

// The schedule bar's words for company stock. Never an amount: an amount on a row is the dose.
export function stockWord(product) {
  if (product.onHand != null && Number(product.onHand) <= 0) return { tone: "hold", label: "Out" };
  if (product.short) return { tone: "hold", label: "Short" };
  return product.lowStock ? { tone: "caution", label: "Low stock" } : null;
}

const LINK = { minHeight: 44, padding: 0, border: "none", background: "transparent", font: "inherit", fontWeight: 500, textAlign: "left", color: "var(--waves-ocean)", cursor: "pointer" };

// A product on a stop's row: its photo and short name, which opens the product, then the stock word when there is one.
export default function ProductName({ product }) {
  const open = useContext(OpenProductContext);
  const stock = stockWord(product);
  const name = fieldName(product.name);
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
      <ProductPhotoById productId={product.id} size={40} />
      <span>
        {open ? <button type="button" className="u-focus-ring" style={LINK} onClick={() => open(product)}>{name}</button> : name}
        {stock && <span style={{ marginLeft: 8, fontSize: 14, fontWeight: 500, whiteSpace: "nowrap", color: stock.tone === "hold" ? "var(--mix-red)" : "var(--mix-muted)" }}>{stock.label}</span>}
      </span>
    </span>
  );
}
