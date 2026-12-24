// admin-ui-standard: v1
import { useState } from 'react';
import { useProductPhoto } from '../lib/productPhotos';

// A product's staff photo beside its name, so the alt stays empty. No photo, or one that will not load, takes no room.
export default function ProductPhoto({ url, size }) {
  const [failed, setFailed] = useState(null);
  if (!url || failed === url) return null;
  return (
    <img src={url} alt="" width={size} height={size} loading="lazy" onError={() => setFailed(url)}
      className="shrink-0 rounded-sm object-contain" style={{ width: size, height: size, background: 'white' }} />
  );
}

// For a screen whose data names the product but carries no picture.
export function ProductPhotoById({ productId, size }) {
  return <ProductPhoto url={useProductPhoto(productId)} size={size} />;
}

// The picture before a product's words. The space stays without a picture, so the names in a list line up.
// `top`: beside a paragraph the picture stays at the name.
export function BesideProductPhoto({ productId, as: Tag = 'div', top = false, children }) {
  return (
    <Tag className={`flex w-full min-w-0 gap-3 ${top ? 'items-start' : 'items-center'}`}>
      <span className="block w-11 shrink-0"><ProductPhotoById productId={productId} size={44} /></span>
      <Tag className="min-w-0 flex-1">{children}</Tag>
    </Tag>
  );
}
