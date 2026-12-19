import { describe, expect, it } from 'vitest';
import {
  directionsHref,
  gateFirstDirectionsHref,
  plainAddressDirectionsHref,
  stopDirectionsHref,
} from './directionsHref';

describe('directionsHref', () => {
  it('is the plain driving-directions link when the visit has no gate', () => {
    expect(directionsHref('123 Main St, Bradenton, FL 34205'))
      .toBe('https://www.google.com/maps/dir/?api=1&destination=123%20Main%20St%2C%20Bradenton%2C%20FL%2034205&travelmode=driving');
    expect(directionsHref('123 Main St', null)).toContain('&destination=123%20Main%20St&travelmode');
    expect(directionsHref('')).toBe('https://www.google.com/maps/dir/?api=1&destination=&travelmode=driving');
  });

  it("routes through the neighborhood's main gate as the one stop before the house", () => {
    expect(directionsHref('123 Main St', { lat: 27.4321, lng: -82.4567 }))
      .toBe('https://www.google.com/maps/dir/?api=1&destination=123%20Main%20St&waypoints=27.4321%2C-82.4567&travelmode=driving');
  });

  it('ignores a gate with a missing or impossible coordinate', () => {
    const plain = directionsHref('123 Main St');
    expect(directionsHref('123 Main St', { lat: 27.4, lng: null })).toBe(plain);
    expect(directionsHref('123 Main St', { lat: 'x', lng: -82.4 })).toBe(plain);
    expect(directionsHref('123 Main St', { lat: 127.4, lng: -82.4 })).toBe(plain);
    expect(directionsHref('123 Main St', {})).toBe(plain);
  });

  it('builds a direct gate-first link without waypoints and rejects 0,0 or invalid coordinates', () => {
    expect(gateFirstDirectionsHref({ lat: 27.4512, lng: -82.4112 }))
      .toBe('https://www.google.com/maps/dir/?api=1&destination=27.4512%2C-82.4112&travelmode=driving');
    expect(gateFirstDirectionsHref({ lat: 0, lng: 0 })).toBeNull();
    expect(gateFirstDirectionsHref({ lat: 95, lng: -82.4 })).toBeNull();
    expect(gateFirstDirectionsHref(null)).toBeNull();
  });

  it('prefers verified gateGuidance.entryGate unless sameCommunity is true, otherwise falls back cleanly', () => {
    const svc = {
      address: '123 Oak Ln, Bradenton, FL',
      gateWaypoint: { lat: 27.43, lng: -82.45 },
      gateGuidance: { entryGate: { lat: 27.4512, lng: -82.4112 } },
    };
    expect(stopDirectionsHref(svc)).toBe(gateFirstDirectionsHref(svc.gateGuidance.entryGate));
    expect(stopDirectionsHref(svc, { sameCommunity: true })).toBe(plainAddressDirectionsHref(svc.address));
    expect(stopDirectionsHref({ address: svc.address, gateWaypoint: svc.gateWaypoint }))
      .toBe(directionsHref(svc.address, svc.gateWaypoint));
  });
});
