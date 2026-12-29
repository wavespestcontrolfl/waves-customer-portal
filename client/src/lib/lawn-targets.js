// client/src/lib/lawn-targets.js

// Fertilizer-family products (incl. micros/biostimulants) target nutrition
// goals rather than pests.
export function productTargetsNutrition(product) {
  const category = String(
    product?.category || product?.product_category || "",
  ).toLowerCase();
  return /(fert|micronutrient|biostimulant)/.test(category);
}
