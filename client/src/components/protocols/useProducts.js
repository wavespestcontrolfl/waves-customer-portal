// The catalog's products with their reviewed uses and what the label says about using them safely. Kept on the device: a tank is mixed,
// and a label looked up, without signal too.
import useSavedAnswer from "../../hooks/useSavedAnswer";

const pick = ({ products }) => products.filter(({ category }) => category !== "supplies");

export default () => useSavedAnswer("/tech/knowledge/reference?section=products", "waves_tech_inventory_mix_products_v1", pick);
