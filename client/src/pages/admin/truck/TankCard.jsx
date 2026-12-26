// admin-ui-standard: v1
// What goes in the big lawn tank: a full one, or less water typed for a top-off, and the amounts follow (owner 2026-12-26).
import { useState } from 'react';
import { ProductPhotoById } from '../../../components/ProductPhoto';
import { NumberField } from '../../../components/protocols/MixGuides';
import { OpenRow } from '../../../components/protocols/SheetRows';
import { Card, CardBody } from '../../../components/ui';
import { LAWN_TANK_GAL, amountText, tankAmount } from './truckDay';

export default function TankCard({ title, tank, later, note }) {
  const [typed, setTyped] = useState(String(LAWN_TANK_GAL));
  const over = Number(typed) > LAWN_TANK_GAL;
  return (
    <Card>
      <CardBody className="!pb-1">
        <h3 className="order-cart-title">{title}</h3>
        <div className="mt-3"><NumberField label="Water to add (gal)" value={typed} onChange={setTyped} error={over ? `The tank holds ${LAWN_TANK_GAL} gal` : undefined} /></div>
        <ul aria-label={title} className="-mx-4 mb-0 mt-3 list-none p-0">
          {tank.products.map((product) => <OpenRow key={product.productId} picture={<ProductPhotoById productId={product.productId} size={44} />} name={product.name} value={tankAmount(product, over ? 0 : Number(typed))} />)}
          <OpenRow name={later ? 'Day uses' : 'Today uses'} note={note} value={amountText({ need: Number(tank.gallons.toFixed(1)), unit: 'gal' })} />
        </ul>
      </CardBody>
    </Card>
  );
}
