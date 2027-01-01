// What an Inventory row reads: a short name with its brand under it (owner 2027-01-01), by the exact catalog name.
// For this list only, never saved on a product: the price check searches stores by the full name, and orders print the saved one.
import { fieldName } from "./field-names";
import rowNames from "../../../shared/inventory-row-names.json";

// names: catalog name to [short name, brand]. epaCompanies: the company number that starts an EPA number; a third part is
// the company selling it under its own name. The Inventory search reads the same file.
const { names: ROW_NAMES, epaCompanies: EPA_COMPANIES } = rowNames;

// A name that starts with one of these reads without it, and the brand goes underneath.
const LEADING_BRANDS = ["LESCO", "Quali-Pro", "Atticus", "Arborjet", "Alligare", "BASF", "BRANDT", "Corteva", "Envu", "Nufarm",
  "Southern Ag", "Espoma Organic", "The Andersons", "Andersons", "Syngenta", "Bloom City", "Blue Planet"];
// "Atticus, LLC" and "LESCO / SiteOne" read as their first name.
const maker = (text) => String(text || "").split(/,| \/| \(/)[0].trim();

const epaCompany = (number) => {
  const [company, , seller] = String(number || "").split("-");
  return EPA_COMPANIES[seller || company] || "";
};

const leadingBrand = (text) => LEADING_BRANDS.find((brand) => String(text || "").toLowerCase().startsWith(`${brand.toLowerCase()} `));

/** { title, brand } for an Inventory row. A short name saved on the product wins over the list here. */
export function inventoryRowName({ name, displayName, manufacturer, epaRegNumber }) {
  const [listed, listedBrand] = (Object.hasOwn(ROW_NAMES, name) && ROW_NAMES[name]) || [];
  const title = displayName || listed || fieldName(name);
  const leading = leadingBrand(title);
  if (leading) return { title: title.slice(leading.length + 1), brand: leading };
  const brand = listed ? listedBrand : leadingBrand(name) || maker(manufacturer) || epaCompany(epaRegNumber);
  return { title, brand: brand && !title.toLowerCase().includes(brand.toLowerCase()) ? brand : "" };
}
