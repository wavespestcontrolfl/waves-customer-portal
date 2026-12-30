import { genericFirst } from '@generic-first';
import { genericForProduct } from './approved-product-generics';
import { fieldName } from './field-names';

/** A product as staff see it: the approved cheaper generic first, its brand as the backup (owner 2026-12-28). A brand that stays first shows
 *  alone. `first` is the name alone, `both` has the backup too. */
export function staffProductName(product) {
  const { name, tag, swapped } = genericFirst(fieldName(product), genericForProduct(product));
  return swapped ? { first: name, both: name + tag } : { first: fieldName(product), both: fieldName(product) };
}
