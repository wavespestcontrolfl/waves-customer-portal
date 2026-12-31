// Every product picture by catalog id, read once and shared: many screens name a product without carrying its picture.
import { useEffect, useState } from 'react';
import { adminFetch } from './adminFetch';
import { requestReason } from './requestReason';

// Under the day a signed link lasts.
const KEEP_MS = 12 * 60 * 60 * 1000;
let reading = null;
let readAt = 0;

async function read() {
  const res = await adminFetch('/admin/inventory/photos');
  if (!res.ok) throw new Error(requestReason("", res.status));
  return (await res.json()).photos || {};
}

function productPhotos() {
  if (!reading || Date.now() - readAt > KEEP_MS) {
    readAt = Date.now();
    // A picture never holds up the screen it is on. The next screen asks again.
    reading = read().catch(() => { reading = null; return {}; });
  }
  return reading;
}

// The next screen asks again.
export function forgetProductPhotos() { reading = null; }

// The picture to show when one is enlarged: the small one at once, then the large one its link names (`#name`), if there is one.
export function useLargePhoto(url) {
  const [large, setLarge] = useState(null);
  useEffect(() => {
    const name = url.startsWith('data:') && url.split('#')[1];
    if (!name) return undefined;
    let current = true;
    adminFetch(`/admin/inventory/photos?large=${encodeURIComponent(name)}`)
      .then((res) => (res.ok ? res.json() : {}))
      .then(({ photo }) => current && photo && setLarge(photo))
      .catch(() => {}); // the small one stays
    return () => { current = false; };
  }, [url]);
  return large || url;
}

export function useProductPhoto(productId) {
  const [found, setFound] = useState({ productId: null, url: null });
  useEffect(() => {
    if (!productId) return undefined;
    let current = true;
    productPhotos().then((photos) => current && setFound({ productId, url: photos[productId] || null }));
    return () => { current = false; };
  }, [productId]);
  return found.productId === productId ? found.url : null;
}
