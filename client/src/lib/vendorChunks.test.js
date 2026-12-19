import { describe, expect, it } from 'vitest';
import { matchVendorChunk } from '../../vite.config';

describe('matchVendorChunk', () => {
  it('groups core React and React Router packages into vendor-react', () => {
    expect(matchVendorChunk('/repo/node_modules/react/index.js')).toBe('vendor-react');
    expect(matchVendorChunk('/repo/node_modules/react-dom/client.js')).toBe('vendor-react');
    expect(matchVendorChunk('/repo/node_modules/scheduler/cjs/scheduler.production.min.js')).toBe('vendor-react');
    expect(matchVendorChunk('/repo/node_modules/react-router-dom/dist/index.mjs')).toBe('vendor-react');
    expect(matchVendorChunk('/repo/node_modules/@remix-run/router/dist/router.js')).toBe('vendor-react');
  });

  it('keeps native Capacitor plugins, charts, maps, and app source out of vendor-react', () => {
    expect(matchVendorChunk('/repo/node_modules/@capacitor/core/dist/index.js')).toBeUndefined();
    expect(matchVendorChunk('/repo/node_modules/@aparajita/capacitor-biometric-auth/dist/esm/index.js')).toBeUndefined();
    expect(matchVendorChunk('/repo/node_modules/recharts/es6/chart/LineChart.js')).toBeUndefined();
    expect(matchVendorChunk('/repo/node_modules/@react-google-maps/api/dist/esm.js')).toBeUndefined();
    expect(matchVendorChunk('/repo/client/src/pages/admin/DispatchPageV2.jsx')).toBeUndefined();
    expect(matchVendorChunk('')).toBeUndefined();
    expect(matchVendorChunk(null)).toBeUndefined();
  });
});
