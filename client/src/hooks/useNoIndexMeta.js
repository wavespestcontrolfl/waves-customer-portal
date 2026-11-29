import { useEffect, useRef } from 'react';

/**
 * Mount-scoped <meta name="robots" content="..."> manager for private/tokenized
 * customer SPA pages. Restores any prior robots meta tag (or removes the tag we
 * created) on unmount so SPA navigation to a public route never inherits noindex.
 */
export function useNoIndexMeta(content = 'noindex, nofollow') {
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const existing = document.querySelector('meta[name="robots"]');
    const priorContent = existing ? existing.getAttribute('content') : null;
    const createdTag = !existing;
    const meta = existing || document.createElement('meta');
    meta.setAttribute('name', 'robots');
    meta.setAttribute('content', content);
    if (createdTag) document.head.appendChild(meta);
    return () => {
      if (createdTag) meta.remove();
      else if (priorContent !== null) meta.setAttribute('content', priorContent);
      else meta.removeAttribute('content');
    };
  }, [content]);
}

/**
 * Mount-scoped document.title manager for customer SPA routes. Captures the
 * pre-mount title once and restores it on unmount if nothing else overwrote it.
 */
export function usePageTitle(title) {
  const priorTitleRef = useRef(null);
  const lastWrittenRef = useRef(null);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    priorTitleRef.current = document.title;
    return () => {
      if (lastWrittenRef.current !== null && document.title === lastWrittenRef.current) {
        document.title = priorTitleRef.current ?? '';
      }
    };
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined' || !title) return;
    document.title = title;
    lastWrittenRef.current = title;
  }, [title]);
}

export default useNoIndexMeta;
