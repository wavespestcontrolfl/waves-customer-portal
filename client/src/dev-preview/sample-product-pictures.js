// A drawn bottle for every product on the Complete service sample pages, so a screenshot shows where the real picture stands.
const BOTTLE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#fff"/><path d="M17 5h6v6l5 5v19H12V16l5-5z" fill="#dbe7f0" stroke="#04395e"/><path d="M12 21h16v8H12z" fill="#04395e"/></svg>')}`;

export function servePictures(products) {
  const photos = Object.fromEntries(products.map(({ id }) => [id, BOTTLE]));
  const next = window.fetch;
  window.fetch = (url, options) => (String(url).includes('/admin/inventory/photos')
    ? Promise.resolve(new Response(JSON.stringify({ photos }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    : next(url, options));
}
