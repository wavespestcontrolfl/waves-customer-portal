'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const sharp = require('sharp');
const geo = require('../services/roof-imagery-geometry');
const roofRead = require('../services/roof-entry-read');

async function makeRgbJpeg(width, height, fillFn) {
  const buf = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = fillFn(x, y, width, height);
      const off = (y * width + x) * 3;
      buf[off] = r;
      buf[off + 1] = g;
      buf[off + 2] = b;
    }
  }
  return sharp(buf, { raw: { width, height, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
}

function streamResponse(buffer, contentType = 'image/jpeg') {
  return {
    ok: true,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? contentType : null) },
    body: (async function* () { yield buffer; }()),
  };
}

describe('roof-imagery-geometry: blank-crop detection', () => {
  test('rejects a solid white JPEG (e.g. Sarasota COS outside extent)', async () => {
    const white = await makeRgbJpeg(128, 128, () => [255, 255, 255]);
    expect(await geo.inspectAerialBuffer(white)).toEqual(expect.objectContaining({ usable: false, reason: 'blank_image' }));
  });

  test('rejects a crop whose center house region is blank even when outer margins have texture', async () => {
    const blankCenter = await makeRgbJpeg(128, 128, (x, y) => {
      const inCenter = x >= 24 && x < 104 && y >= 24 && y < 104;
      if (inCenter) return [252, 252, 252];
      return (x + y) % 2 === 0 ? [30, 120, 40] : [180, 90, 70];
    });
    expect(await geo.inspectAerialBuffer(blankCenter)).toEqual(expect.objectContaining({ usable: false, reason: 'blank_center' }));
  });

  test('accepts a bright white metal roof surrounded by lawn and shadow contrast in the center crop', async () => {
    const whiteRoof = await makeRgbJpeg(128, 128, (x, y) => {
      const onRoof = x >= 44 && x < 84 && y >= 44 && y < 84;
      const inShadow = x >= 84 && x < 92 && y >= 44 && y < 88;
      if (onRoof) return [245, 245, 248];
      if (inShadow) return [25, 35, 30];
      return [55, 118, 62];
    });
    const res = await geo.inspectAerialBuffer(whiteRoof);
    expect(res.usable).toBe(true);
    expect(res.width).toBe(128);
    expect(res.height).toBe(128);
  });

  test('rejects corrupt non-image bytes fail-closed', async () => {
    expect(await geo.inspectAerialBuffer(Buffer.from('not a real jpeg buffer at all 0123456789'))).toEqual({
      usable: false,
      reason: 'corrupt_image',
    });
  });
});

describe('roof-imagery-geometry: local-meter scale and 3D slope math', () => {
  test('measures a 40x60 ft rectangle identically regardless of pixel export dimensions at 27.46 deg N', () => {
    const lat = 27.46;
    const lng = -82.57;
    const [xmin, ymin, xmax, ymax] = geo.cropBounds(lat, lng, 60);
    const frameSmall = geo.buildMetricFrame({ xmin, ymin, xmax, ymax }, 512, 512, lat);
    const frameLarge = geo.buildMetricFrame({ xmin, ymin, xmax, ymax }, 1024, 1024, lat);
    const dx = (40 * 0.3048) / frameSmall.groundWidthM;
    const dy = (60 * 0.3048) / frameSmall.groundHeightM;
    const rect = [
      { x: 0.3, y: 0.3 }, { x: 0.3 + dx, y: 0.3 },
      { x: 0.3 + dx, y: 0.3 + dy }, { x: 0.3, y: 0.3 + dy }, { x: 0.3, y: 0.3 },
    ];
    expect(geo.measureRunFeet(rect, frameSmall)).toBeCloseTo(200, 1);
    expect(geo.measureRunFeet(rect, frameLarge)).toBe(geo.measureRunFeet(rect, frameSmall));
  });

  test('computes exact horizontal eave, rake slope, and equal-pitch hip/valley diagonal lengths', () => {
    expect(geo.slopeAdjustedFeet(40, 6, 'eave')).toBe(40);
    expect(geo.slopeAdjustedFeet(40, 6, 'ridge')).toBe(40);
    expect(geo.slopeAdjustedFeet(40, 6, 'rake')).toBe(44.72);
    expect(geo.slopeAdjustedFeet(40, 6, 'hip')).toBe(42.43);
    expect(geo.slopeAdjustedFeet(40, 6, 'valley')).toBe(42.43);
  });
});

describe('roof-imagery-geometry: 4-county routing, SSRF guard, and legacy replay', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  test('routes Manatee 2026, Hillsborough 2023, Charlotte 2026, and all of Sarasota County 2026', () => {
    expect(geo.resolvePrimarySource(27.46, -82.57, 'Manatee').source).toBe('manatee_2026_rgb');
    expect(geo.resolvePrimarySource(27.72, -82.43, 'Hillsborough County').source).toBe('hillsborough_2023_3in');
    expect(geo.resolvePrimarySource(26.95, -82.09, 'Charlotte').source).toBe('charlotte_2026');
    expect(geo.resolvePrimarySource(27.336, -82.531, 'Sarasota').source).toBe('sarasota_county_2026_3in');
    expect(geo.resolvePrimarySource(27.0998, -82.4543, 'Sarasota').source).toBe('sarasota_county_2026_3in');
    expect(geo.resolvePrimarySource(27.20, -81.85, 'DeSoto')).toBeNull();
  });

  test('preserves legacy manatee_2025_rgb cropImageUrl for historical roof_entry_reads rows', () => {
    const url = roofRead.cropImageUrl({ image_source: 'manatee_2025_rgb', crop_lat: 27.46, crop_lng: -82.57 });
    expect(url).toContain('/2025/AERIAL_2025_RGB/ImageServer/exportImage');
  });

  test('a saved City of Sarasota roof read still opens its own photo', () => {
    expect(roofRead.cropImageUrl({ image_source: 'sarasota_2025_3in', crop_lat: 27.33, crop_lng: -82.53 })).toContain('/Aerials_COS_2025/ImageServer/exportImage');
  });

  test('a quote gets the newest county photos with when they were taken, and none outside the counties we have', () => {
    const [lot, house] = geo.countyPhotos(27.0998, -82.4543, 'Sarasota');
    expect(lot).toEqual({ url: expect.stringContaining('/SC2026/ImageServer/exportImage?bbox='), flown: 'Dec 2025 to Jan 2026' });
    const width = ({ url }) => { const [x1, , x2] = new URL(url).searchParams.get('bbox').split(',').map(Number); return x2 - x1; };
    expect(width(lot)).toBeGreaterThan(width(house));
    expect(geo.countyPhotos(26.95, -82.09, 'Charlotte County')[0].flown).toBe('2026');
    expect(geo.countyPhotos(27.2, -81.85, 'DeSoto')).toEqual([]);
    expect(geo.countyPhotos(null, null, 'Manatee')).toEqual([]);
  });

  test('rejects cross-host or non-HTTPS ArcGIS meta.href and falls back safely to the canonical export URL', async () => {
    expect(geo.isSafeMetaHref('https://www.mymanatee.org/temp/a.jpg', geo.COUNTY_IMAGERY.manatee.exportUrl)).toBe(true);
    expect(geo.isSafeMetaHref('http://www.mymanatee.org/temp/a.jpg', geo.COUNTY_IMAGERY.manatee.exportUrl)).toBe(false);
    expect(geo.isSafeMetaHref('https://169.254.169.254/latest/meta-data', geo.COUNTY_IMAGERY.manatee.exportUrl)).toBe(false);

    const validJpeg = await makeRgbJpeg(96, 96, (x, y) => (x >= 28 && x < 68 && y >= 28 && y < 68 ? [190, 175, 160] : [50, 115, 58]));
    const [xmin, ymin, xmax, ymax] = geo.cropBounds(27.46, -82.57, 60);
    const seenUrls = [];
    global.fetch = jest.fn(async (url) => {
      const s = String(url);
      seenUrls.push(s);
      if (s.includes('f=json')) {
        return {
          ok: true,
          headers: { get: () => 'application/json' },
          json: async () => ({ href: 'https://evil.example/ssrf.jpg', extent: { xmin, ymin, xmax, ymax } }),
        };
      }
      return streamResponse(validJpeg);
    });

    const out = await geo.fetchGeoreferencedAerial(27.46, -82.57, 'Manatee', { requestMeta: true, allowFallback: false });
    expect(out).not.toBeNull();
    expect(seenUrls.some((u) => u.includes('evil.example'))).toBe(false);
    expect(seenUrls.some((u) => u.includes('mymanatee.org') && u.includes('f=image'))).toBe(true);
  });

  test('falls back from blank primary crop to USGS NAIP when allowFallback is true', async () => {
    const blank = await makeRgbJpeg(96, 96, () => [255, 255, 255]);
    const real = await makeRgbJpeg(96, 96, (x, y) => (x >= 28 && x < 68 && y >= 28 && y < 68 ? [190, 175, 160] : [50, 115, 58]));
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('mymanatee.org')) return streamResponse(blank);
      return streamResponse(real);
    });
    const out = await geo.fetchGeoreferencedAerial(27.46, -82.57, 'Manatee', { allowFallback: true });
    expect(out.source).toBe('usgs_naip_fl');
    expect(out.fallbackUsed).toBe(true);
  });

  test('builds plain $0 Street View and Apple Look Around external links', () => {
    const links = geo.buildReferenceLinks(27.46, -82.57);
    expect(links.streetView).toContain('google.com/maps/@?api=1&map_action=pano&viewpoint=27.460000,-82.570000');
    expect(links.appleLookAround).toContain('maps.apple.com/?ll=27.460000,-82.570000');
  });
});
