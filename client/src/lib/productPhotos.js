// Every product picture by catalog id, read once and shared: many screens name a product without carrying its picture.
import { useEffect, useState } from 'react';
import { adminFetch } from './adminFetch';

// Under the day a signed link lasts.
const KEEP_MS = 12 * 60 * 60 * 1000;
let reading = null;
let readAt = 0;

async function read() {
  const res = await adminFetch('/admin/inventory/photos');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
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

// After the office replaces a photo.
export function forgetProductPhotos() { reading = null; }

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
