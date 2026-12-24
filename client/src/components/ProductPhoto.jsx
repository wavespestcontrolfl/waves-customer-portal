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
