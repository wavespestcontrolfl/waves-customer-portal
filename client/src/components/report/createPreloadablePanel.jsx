import { Suspense } from 'react';
import { lazyPanel } from '../LazyPanel';
import { staffTab, trackStaffImport } from '../../lib/staleChunkReload';

// Code-split heavy service-specific dashboards, maps, and PDF document via
// lazyPanel so each report open only downloads the chunks for its service line
// and mode, while preloading eligible chunks before data commits so prints and
// interactive cards render in a single frame.
export default function createPreloadablePanel(loader, pick = (mod) => mod?.default) {
  let resolved = null;
  let inflight = null;
  const load = () => {
    if (resolved) return Promise.resolve({ default: resolved });
    if (!inflight) {
      const runLoader = () => (typeof window !== 'undefined' && staffTab() ? trackStaffImport(loader) : loader());
      inflight = runLoader()
        .then((mod) => {
          // Preserve an undefined missing-module signal so lazyPanel shows its fallback cleanly.
          if (!mod) {
            inflight = null;
            return mod;
          }
          const Comp = pick(mod);
          if (Comp) resolved = Comp;
          return { default: Comp };
        })
        .catch((err) => {
          inflight = null;
          throw err;
        });
    }
    return inflight;
  };
  const LazyComp = lazyPanel(load);
  function Panel(props) {
    if (resolved) {
      const Comp = resolved;
      return <Comp {...props} />;
    }
    return (
      <Suspense fallback={null}>
        <LazyComp {...props} />
      </Suspense>
    );
  }
  Panel.preload = load;
  return Panel;
}
