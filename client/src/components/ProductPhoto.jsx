// admin-ui-standard: v1
import { useState } from 'react';
import { useLargePhoto, useProductPhoto } from '../lib/productPhotos';
import PhotoViewer from './PhotoViewer';
import './ProductPhoto.css';

function EnlargedPhoto({ url, name, onClose }) {
  return <PhotoViewer src={useLargePhoto(url)} alt={name} onClose={onClose} paper />;
}

// A product's picture beside its name, so the alt stays empty. No photo, or one that will not load, takes no room.
// With `enlarge` (the item's name) a tap shows the picture large. Leave it off inside a button.
export default function ProductPhoto({ url, size, enlarge }) {
  const [failed, setFailed] = useState(null);
  const [open, setOpen] = useState(false);
  if (!url || failed === url) return null;
  const picture = (
    <img src={url} alt="" width={size} height={size} loading="lazy" onError={() => setFailed(url)}
      className="product-photo shrink-0 rounded-sm object-contain" style={{ width: size, height: size }} />
  );
  if (!enlarge) return picture;
  return (
    <>
      <button type="button" aria-label={`Enlarge picture of ${enlarge}`} className="u-focus-ring flex min-h-11 shrink-0 cursor-zoom-in items-center border-0 bg-transparent p-0"
        // Safari does not focus a tapped button, and closing the picture returns to what had focus.
        onClick={(event) => { event.stopPropagation(); event.currentTarget.focus({ preventScroll: true }); setOpen(true); }}>
        {picture}
      </button>
      {open && <EnlargedPhoto url={url} name={enlarge} onClose={() => setOpen(false)} />}
    </>
  );
}

// For a screen whose data names the product but carries no picture.
export function ProductPhotoById({ productId, size, enlarge }) {
  return <ProductPhoto url={useProductPhoto(productId)} size={size} enlarge={enlarge} />;
}

// The picture before a product's words. The space stays without a picture, so the names in a list line up.
// `top`: beside a paragraph the picture stays at the name.
export function BesideProductPhoto({ productId, as: Tag = 'div', top = false, enlarge, children }) {
  return (
    <Tag className={`flex w-full min-w-0 gap-3 ${top ? 'items-start' : 'items-center'}`}>
      <span className="block w-11 shrink-0"><ProductPhotoById productId={productId} size={44} enlarge={enlarge} /></span>
      <Tag className="min-w-0 flex-1">{children}</Tag>
    </Tag>
  );
}
