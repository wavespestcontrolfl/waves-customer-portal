// client/src/components/tech/CatalogPhoto.jsx
//
// A product's picture beside its name on the Complete sheets (owner 2026-12-23). The pictures are read once and shared by every
// sheet; a product with no picture, or a failed read, shows only its name.
import React, { useEffect, useState } from 'react';
import ProductPhoto from '../ProductPhoto';
import { adminFetch } from '../../utils/admin-fetch';

let loading = null;
function loadPhotos() {
  loading ??= adminFetch('/admin/dispatch/products/photos', { redirectOn401: false })
    .then((data) => data?.photos || {})
    .catch(() => { loading = null; return {}; });
  return loading;
}

export default function CatalogPhoto({ productId, size = 40 }) {
  const [photos, setPhotos] = useState(null);
  useEffect(() => {
    let open = true;
    loadPhotos().then((found) => { if (open) setPhotos(found); });
    return () => { open = false; };
  }, []);
  return <ProductPhoto url={photos?.[productId]} size={size} />;
}
