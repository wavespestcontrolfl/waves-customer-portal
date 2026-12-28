// admin-ui-standard: v1
// A card of slides and the pictures in it, the same on the Truck tab and in an SOP.
import { BatteryCharging, Flashlight, Hand, Package, SprayCan, Wrench } from 'lucide-react';
import ProductPhoto from '../ProductPhoto';
import { Card, CardBody } from '../ui';
import { useProductPhoto } from '../../lib/productPhotos';
import SlideRow from './SlideRow';

// Every block reads alike: its title, then one thing at a time.
export const Section = ({ title, children }) => <Card><CardBody><SlideRow title={title}>{children}</SlideRow></CardBody></Card>;

// What stands in for a picture we do not have yet.
const GEAR_ICONS = { flashlight: Flashlight, headlamp: Flashlight, gloves: Hand, nitrile_gloves_14: Hand, laminate_gloves: Hand, milwaukee_batteries: BatteryCharging, backpack_sprayer: SprayCan, weed_backpack: SprayCan, mist_blower: SprayCan, bg_sprayer: SprayCan, lawn_gun_tip: SprayCan };

export const Icon = ({ of: Shape }) => <Shape size={44} aria-hidden="true" />;

export function ProductPicture({ productId }) {
  const url = useProductPhoto(productId);
  return url ? <ProductPhoto url={url} size={96} /> : <Icon of={Package} />;
}

export const gearPicture = ({ key, photo }) => (photo ? <ProductPhoto url={photo} size={96} /> : <Icon of={GEAR_ICONS[key] || Wrench} />);
