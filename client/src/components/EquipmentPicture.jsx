// admin-ui-standard: v1
import { makerLogo } from '../lib/makerBrands';
import { BrandLogo } from './admin/BrandLogo';
import ProductPhoto from './ProductPhoto';

// A machine or tool's stock picture; until it has one, its maker's logo in the same space.
export default function EquipmentPicture({ item: { name, make, photoUrl } }) {
  return (
    <span className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-md border border-zinc-200 bg-white">
      {photoUrl ? <ProductPhoto url={photoUrl} size={64} /> : <BrandLogo name={make || name} logo={makerLogo(make || name)} size="lg" />}
    </span>
  );
}
