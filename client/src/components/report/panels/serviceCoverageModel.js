import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Lock,
  MapPin,
} from 'lucide-react';
import { formatEnumLabel } from './reportPanelUtils';

export const COVERAGE_VIEWBOX = { width: 640, height: 340, padding: 28 };
export const COVERAGE_STATUSES = {
  completed: { label: 'Completed', tone: 'green', Icon: CheckCircle2 },
  treated: { label: 'Treated', tone: 'green', Icon: CheckCircle2 },
  partially_treated: { label: 'Partially treated', tone: 'light-green', Icon: CheckCircle2 },
  serviced: { label: 'Completed', tone: 'green', Icon: CheckCircle2 },
  inspected: { label: 'Inspected', tone: 'blue', Icon: Eye },
  checked: { label: 'Checked', tone: 'blue', Icon: MapPin },
  spot_treated: { label: 'Spot-treated', tone: 'blue', Icon: Eye },
  skipped: { label: 'Skipped', tone: 'orange', Icon: AlertTriangle },
  inaccessible: { label: 'Inaccessible', tone: 'orange', Icon: AlertTriangle },
  needs_attention: { label: 'Needs Attention', tone: 'orange', Icon: AlertTriangle },
  needs_follow_up: { label: 'Follow-Up Recommended', tone: 'orange', Icon: AlertTriangle },
  activity_found: { label: 'Activity found', tone: 'orange', Icon: MapPin },
  entry_point_found: { label: 'Entry point noted', tone: 'orange', Icon: MapPin },
  blocked: { label: 'Blocked', tone: 'red', Icon: Lock },
  device_checked: { label: 'Checked', tone: 'blue', Icon: MapPin },
  device_placed: { label: 'Placed', tone: 'green', Icon: MapPin },
  not_included: { label: 'Not included', tone: 'gray', Icon: AlertTriangle },
  not_serviced: { label: 'Not Serviced', tone: 'gray', Icon: AlertTriangle },
};
export const EVIDENCE_COPY = {
  technician_confirmed: 'Marked completed by your technician.',
  gps_assisted: 'Technician visit location was used to help confirm service.',
  equipment_verified: 'Treatment activity was recorded for this area.',
  device_logged: 'Device activity was logged during the visit.',
};

export function normalizeCoverageServiceType(value) {
  const raw = String(value || '').toLowerCase();
  if (raw.includes('lawn') || raw.includes('turf')) return 'lawn';
  if (raw.includes('pest') || raw === 'pest_control' || raw.includes('termite') || raw.includes('rodent')) return 'pest_control';
  if (raw.includes('mosquito')) return 'mosquito';
  if (raw.includes('tree') || raw.includes('shrub') || raw.includes('palm')) return 'tree_shrub';
  return 'other';
}

export function normalizeServiceCoverageLine(...values) {
  const raw = values.map((value) => String(value || '').toLowerCase().replace(/[_-]+/g, ' ')).filter(Boolean).join(' ');
  if (raw.includes('tree') || raw.includes('shrub') || raw.includes('palm') || raw.includes('ornamental')) return 'tree_shrub';
  if (raw.includes('termite')) return 'termite';
  if (raw.includes('mosquito')) return 'mosquito';
  if (raw.includes('rodent') || raw.includes('rat') || raw.includes('mouse')) return 'rodent';
  if (raw.includes('lawn') || raw.includes('turf') || raw.includes('weed') || raw.includes('fertil')) return 'lawn';
  if (raw.includes('commercial')) return 'commercial';
  if (raw.includes('pest') || raw.includes('roach') || raw.includes('ant') || raw.includes('spider')) return 'pest';
  return 'other';
}

export function normalizeCoverageStatus(status, actionTypes = []) {
  const raw = [status, ...[].concat(actionTypes || [])]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
  if (/\b(inaccessible|locked|no access|access issue|blocked)\b/.test(raw)) return 'inaccessible';
  if (/\b(needs attention|activity found|issue noted|customer action)\b/.test(raw)) return 'needs_attention';
  if (/\b(follow up|follow-up|return visit)\b/.test(raw)) return 'needs_follow_up';
  if (/\b(skip|skipped|weather)\b/.test(raw)) return 'skipped';
  if (/\b(not serviced|not included)\b/.test(raw)) return 'not_serviced';
  if (/\b(inspect(?:ed|ion)?|no activity found|entry point found)\b/.test(raw)) return 'inspected';
  if (/\b(station checked|device checked|checked|monitor)\b/.test(raw)) return 'checked';
  if (/\b(treat|treated|spot treated)\b/.test(raw)) return 'treated';
  return 'completed';
}

export function coverageStatusConfig(status) {
  return COVERAGE_STATUSES[status] || { label: formatEnumLabel(status) || 'Service location', tone: 'gray', Icon: MapPin };
}

export function coverageLegendKey(status, serviceType) {
  if (status === 'completed' || status === 'treated' || status === 'serviced' || status === 'device_placed') return 'green';
  if (status === 'partially_treated') return 'light-green';
  if (status === 'inspected' || status === 'checked' || status === 'spot_treated' || status === 'device_checked') return 'blue';
  if (status === 'activity_found' || status === 'entry_point_found' || status === 'skipped' || status === 'inaccessible' || status === 'needs_attention' || status === 'needs_follow_up') return 'orange';
  if (status === 'blocked') return 'red';
  if (status === 'not_included' || status === 'not_serviced') return 'gray';
  return serviceType === 'lawn' ? 'green' : 'blue';
}

export function coverageLegendLabel(key, serviceType, statuses) {
  if (key === 'green') return statuses.includes('treated') ? 'Treated' : 'Completed';
  if (key === 'light-green') return 'Partially treated';
  if (key === 'blue') return serviceType === 'lawn' ? 'Inspected / spot-treated' : 'Inspected';
  if (key === 'orange') {
    return serviceType === 'pest_control'
      ? (statuses.some((status) => status === 'activity_found' || status === 'entry_point_found') ? 'Activity found / skipped' : 'Skipped / inaccessible')
      : 'Skipped / inaccessible';
  }
  if (key === 'red') return 'Blocked / unsafe';
  if (key === 'gray') return 'Not included';
  return formatEnumLabel(key);
}

export function coverageLegendItems(locations, serviceType) {
  const statuses = locations.map((location) => location.status).filter(Boolean);
  const seen = new Set();
  return statuses.map((status) => {
    const key = coverageLegendKey(status, serviceType);
    if (seen.has(key)) return null;
    seen.add(key);
    const Icon = coverageStatusConfig(status).Icon;
    return {
      key,
      tone: key,
      Icon,
      label: coverageLegendLabel(key, serviceType, statuses),
    };
  }).filter(Boolean);
}

export function formatSqFt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  return `${Math.round(n).toLocaleString()} sq ft`;
}

export function coverageReasonText(location, serviceType) {
  const reason = String(location.skippedReason || location.blockedReason || '').trim();
  if (!reason) return '';
  if (location.status === 'blocked') return `Blocked because: ${reason}`;
  if (serviceType === 'pest_control' && (location.status === 'skipped' || location.status === 'inaccessible')) {
    return `Could not access: ${reason}`;
  }
  if (location.status === 'skipped' || location.status === 'inaccessible') return `Skipped because: ${reason}`;
  return reason;
}

export function coverageSummaryParts(location, serviceType) {
  return [
    coverageStatusConfig(location.status).label,
    coverageReasonText(location, serviceType),
    location.customerVisibleNote,
    formatSqFt(location.areaSqFt),
  ].filter(Boolean);
}

export function coverageGeometryPairs(value, output = []) {
  if (!Array.isArray(value)) return output;
  if (value.length >= 2 && Number.isFinite(Number(value[0])) && Number.isFinite(Number(value[1]))) {
    output.push([Number(value[0]), Number(value[1])]);
    return output;
  }
  value.forEach((entry) => coverageGeometryPairs(entry, output));
  return output;
}

export function coverageLocationPairs(location) {
  return coverageGeometryPairs(location.geometry?.coordinates);
}

export function hasRenderableCoverageGeometry(location) {
  return Boolean(location?.geometry?.type && coverageLocationPairs(location).length);
}

export function coverageDisplayLocation(location, preferImageGeometry = false) {
  if (preferImageGeometry && location?.imageGeometry?.type) {
    return { ...location, geometry: location.imageGeometry };
  }
  return location;
}

export function coverageImageDisplayLocation(location) {
  return location?.imageGeometry?.type
    ? { ...location, geometry: location.imageGeometry }
    : { ...location, geometry: undefined };
}

export function buildCoverageProjection(locations) {
  const pairs = locations.flatMap(coverageLocationPairs);
  if (!pairs.length) return null;
  let minX = Math.min(...pairs.map(([x]) => x));
  let maxX = Math.max(...pairs.map(([x]) => x));
  let minY = Math.min(...pairs.map(([, y]) => y));
  let maxY = Math.max(...pairs.map(([, y]) => y));
  const coordinatesAreNormalized = minX >= 0 && maxX <= 1 && minY >= 0 && maxY <= 1;
  if (coordinatesAreNormalized) return { mode: 'normalized' };
  const coordinatesAreLocal = minX >= 0 && maxX <= COVERAGE_VIEWBOX.width && minY >= 0 && maxY <= COVERAGE_VIEWBOX.height;
  if (coordinatesAreLocal) return { mode: 'local' };
  if (minX === maxX) {
    minX -= 0.0005;
    maxX += 0.0005;
  }
  if (minY === maxY) {
    minY -= 0.0005;
    maxY += 0.0005;
  }
  const hasNegative = pairs.some(([x, y]) => x < 0 || y < 0);
  const yDown = !hasNegative;
  return { minX, maxX, minY, maxY, yDown };
}

export function projectCoveragePoint(point, projection) {
  const { width, height, padding } = COVERAGE_VIEWBOX;
  const [rawX, rawY] = point;
  if (projection.mode === 'normalized') {
    return { x: Number(rawX) * width, y: Number(rawY) * height };
  }
  if (projection.mode === 'local') {
    return { x: Number(rawX), y: Number(rawY) };
  }
  const x = padding + ((Number(rawX) - projection.minX) / (projection.maxX - projection.minX)) * (width - padding * 2);
  const yRatio = (Number(rawY) - projection.minY) / (projection.maxY - projection.minY);
  const y = projection.yDown
    ? padding + yRatio * (height - padding * 2)
    : padding + (1 - yRatio) * (height - padding * 2);
  return { x, y };
}

export function coverageLinePath(coordinates = [], projection) {
  return coordinates.map((point, index) => {
    const { x, y } = projectCoveragePoint(point, projection);
    return `${index === 0 ? 'M' : 'L'} ${x} ${y}`;
  }).join(' ');
}

export function coveragePolygonPath(coordinates = [], projection) {
  return coordinates.map((ring) => `${coverageLinePath(ring, projection)} Z`).join(' ');
}

export function coverageGeometryCenter(geometry, projection) {
  const pairs = coverageGeometryPairs(geometry?.coordinates);
  if (!pairs.length || !projection) return null;
  const xs = pairs.map(([x]) => x);
  const ys = pairs.map(([, y]) => y);
  return projectCoveragePoint([
    (Math.min(...xs) + Math.max(...xs)) / 2,
    (Math.min(...ys) + Math.max(...ys)) / 2,
  ], projection);
}

export function coverageMarkerText(status) {
  if (status === 'device_checked' || status === 'device_placed') return 'D';
  if (status === 'inspected' || status === 'spot_treated') return 'i';
  if (status === 'completed' || status === 'treated' || status === 'serviced' || status === 'partially_treated') return 'A';
  return '!';
}

export const DEFAULT_SERVICE_COVERAGE_COPY = {
  defaultTitle: 'Service Area Map',
  titleByServiceLine: {
    pest: 'Service Area Map',
    lawn: 'Lawn Service Area Map',
    termite: 'Inspection & Treatment Map',
    tree_shrub: 'Tree & Shrub Service Map',
    mosquito: 'Mosquito Service Area Map',
    rodent: 'Rodent Service Area Map',
    commercial: 'Service Area Map',
    other: 'Service Area Map',
  },
  introByServiceLine: {
    default: "Here's where your technician completed work, inspected, or marked an area as inaccessible during today's visit.",
    pest: "Here's where your technician completed pest control service, inspected, or marked an area as inaccessible during today's visit.",
    lawn: "Here's where your technician completed lawn service, inspected, or marked an area as inaccessible during today's visit.",
    termite: "Here's where your technician inspected, treated, checked stations, or marked an area as inaccessible during today's visit.",
    tree_shrub: "Here's where your technician inspected, treated, or marked landscape areas that need attention during today's visit.",
    mosquito: "Here's where your technician completed mosquito service, inspected, or marked an area as inaccessible during today's visit.",
    rodent: "Here's where your technician checked rodent service areas, inspected, or marked an area as inaccessible during today's visit.",
  },
  disclaimerText: 'Service coverage is based on technician-marked locations and available visit data. It is not a property survey.',
  statusLabels: {
    completed: 'Completed',
    treated: 'Treated',
    inspected: 'Inspected',
    checked: 'Checked',
    inaccessible: 'Inaccessible',
    needs_attention: 'Needs Attention',
    needs_follow_up: 'Follow-Up Recommended',
    skipped: 'Skipped',
    not_serviced: 'Not Serviced',
  },
};

export function coverageAreaKey(areaName) {
  const text = String(areaName || '').toLowerCase();
  if (/\bentry|door|window|threshold|opening|access point\b/.test(text)) return 'entry_points';
  if (/\bperimeter|foundation|exterior\b/.test(text)) return 'perimeter';
  if (/\bstation|bait\b/.test(text)) return 'station';
  if (/\bfront lawn|back lawn|side yard|turf|yard|lawn\b/.test(text)) return 'lawn';
  if (/\bplant|shrub|tree|palm|hedge|landscape\b/.test(text)) return 'plant';
  return 'generic';
}

export function serviceCoverageDescription(location, { areaName, status, serviceLine }) {
  const explicit = String(
    location.customerDescription
    || location.customer_description
    || location.descriptionForCustomer
    || location.customerVisibleNote
    || location.customer_visible_note
    || '',
  ).trim();
  if (explicit && !/^(perimeter|entry points?|treated|serviced)$/i.test(explicit)) return explicit;

  const reason = String(location.inaccessibleReason || location.inaccessible_reason || location.skippedReason || location.skipped_reason || '').trim();
  const areaKey = coverageAreaKey(areaName);
  if (status === 'inaccessible') return reason ? `Technician could not access this area because ${reason}.` : 'Technician could not access this area.';
  if (status === 'needs_attention') return 'Technician noted an issue that may need attention.';
  if (status === 'needs_follow_up') return 'Technician flagged this area for follow-up.';
  if (status === 'skipped') return reason ? `Service was skipped because ${reason}.` : 'Service was skipped for this area.';
  if (status === 'not_serviced') return 'This area was not serviced on this visit.';
  if (serviceLine === 'termite' && (areaKey === 'station' || status === 'checked')) return 'Station checked.';
  if (serviceLine === 'termite' && status === 'inspected') return 'Inspection completed.';
  if (status === 'inspected' || status === 'checked') return `${areaName} inspected.`;
  if ((serviceLine === 'pest' || serviceLine === 'rodent' || serviceLine === 'mosquito') && areaKey === 'perimeter') return 'Exterior perimeter service completed.';
  if ((serviceLine === 'pest' || serviceLine === 'rodent' || serviceLine === 'mosquito') && areaKey === 'entry_points') return 'Entry points inspected and treated.';
  if (serviceLine === 'lawn') return String(location.status || '').toLowerCase().includes('weed') ? 'Weed control applied.' : 'Lawn treatment completed.';
  if (serviceLine === 'tree_shrub') return 'Plant health treatment completed.';
  if (status === 'treated') return `${areaName} treatment completed.`;
  return `${areaName} service completed.`;
}

export function serviceCoverageSummary(items = []) {
  return items.reduce((summary, item) => {
    if (item.status === 'inspected' || item.status === 'checked') summary.inspectedCount += 1;
    else if (item.status === 'inaccessible') summary.inaccessibleCount += 1;
    else if (item.status === 'needs_attention' || item.status === 'needs_follow_up') summary.needsAttentionCount += 1;
    else if (item.status === 'skipped' || item.status === 'not_serviced') summary.skippedCount += 1;
    else summary.completedCount += 1;
    return summary;
  }, {
    completedCount: 0,
    inspectedCount: 0,
    inaccessibleCount: 0,
    needsAttentionCount: 0,
    skippedCount: 0,
  });
}

export function isCoverageItemVisible(location = {}) {
  return location.isVisibleToCustomer !== false
    && location.customerVisible !== false
    && location.customer_visible !== false
    && location.internalOnly !== true
    && location.internal_only !== true;
}

export function normalizeServiceCoverage(report = {}, configOverride = {}) {
  const config = {
    ...DEFAULT_SERVICE_COVERAGE_COPY,
    ...configOverride,
    titleByServiceLine: { ...DEFAULT_SERVICE_COVERAGE_COPY.titleByServiceLine, ...(configOverride.titleByServiceLine || {}) },
    introByServiceLine: { ...DEFAULT_SERVICE_COVERAGE_COPY.introByServiceLine, ...(configOverride.introByServiceLine || {}) },
    statusLabels: { ...DEFAULT_SERVICE_COVERAGE_COPY.statusLabels, ...(configOverride.statusLabels || {}) },
  };

  if (report.serviceCoverage?.enabled === false) return { ...report.serviceCoverage, enabled: false };
  if (report.serviceCoverage?.enabled) {
    return {
      ...report.serviceCoverage,
      title: report.serviceCoverage.title || config.defaultTitle,
      intro: report.serviceCoverage.intro || report.serviceCoverage.introText || config.introByServiceLine.default,
      disclaimer: report.serviceCoverage.disclaimer || config.disclaimerText,
      items: Array.isArray(report.serviceCoverage.items) ? report.serviceCoverage.items : [],
      settings: {
        showMap: true,
        showList: true,
        showSummaryCounts: true,
        defaultLayout: 'split',
        ...(report.serviceCoverage.settings || {}),
      },
    };
  }

  const serviceLine = normalizeServiceCoverageLine(report.serviceLine, report.serviceType, report.serviceDisplayName, report.coverageServiceType);
  const zoneById = new Map((report.zones || []).map((zone, index) => [String(zone.id), {
    ...zone,
    letter: zone.letter || String.fromCharCode(65 + (index % 26)),
  }]));
  const locations = Array.isArray(report.serviceLocations) ? report.serviceLocations.filter(isCoverageItemVisible) : [];
  const serviceAreas = Array.isArray(report.serviceAreas) ? report.serviceAreas.filter(Boolean) : [];
  const sourceRows = locations.length ? locations : serviceAreas.map((area, index) => ({
    id: `coverage_area_${index + 1}`,
    name: area,
    status: 'completed',
  }));
  const items = sourceRows.map((location, index) => {
    const zone = zoneById.get(String(location.zoneId || location.zone_id || ''));
    const status = normalizeCoverageStatus(location.status, location.actionTypes || location.action_types);
    const areaName = String(location.areaName || location.area_name || location.name || zone?.label || `Area ${index + 1}`).trim();
    const markerLabel = String(location.markerLabel || location.marker_label || zone?.letter || String.fromCharCode(65 + (index % 26))).trim();
    return {
      id: String(location.id || `coverage_item_${index + 1}`),
      serviceLine,
      markerLabel,
      areaName,
      customerDescription: serviceCoverageDescription(location, { areaName, status, serviceLine }),
      status,
      customerStatusLabel: config.statusLabels[status] || coverageStatusConfig(status).label,
      statusLabel: config.statusLabels[status] || coverageStatusConfig(status).label,
      zoneId: location.zoneId || location.zone_id || zone?.id || null,
      geometry: location.geometry || location.geometryGeoJson || location.geometry_geojson || zone?.geometryGeoJson || zone?.geometry || null,
      imageGeometry: location.imageGeometry || location.image_geometry || zone?.geometryImage || zone?.geometry_image || null,
      sortOrder: Number.isFinite(Number(location.sortOrder || location.sort_order)) ? Number(location.sortOrder || location.sort_order) : index,
    };
  }).filter((item, index, all) => all.findIndex((candidate) => (
    candidate.markerLabel === item.markerLabel
    && candidate.areaName.toLowerCase() === item.areaName.toLowerCase()
    && candidate.status === item.status
  )) === index);

  const itemsWithGeometry = items.filter(hasRenderableCoverageGeometry);
  if (!items.length && !itemsWithGeometry.length) return { enabled: false };
  const title = config.titleByServiceLine[serviceLine] || config.defaultTitle;
  const intro = config.introByServiceLine[serviceLine] || config.introByServiceLine.default;
  return {
    enabled: true,
    serviceLine,
    title,
    intro,
    introText: intro,
    address: report.propertyAddress || report.serviceAddress || '',
    serviceDate: report.serviceDate || '',
    disclaimer: config.disclaimerText,
    summary: serviceCoverageSummary(items),
    legend: coverageLegendItems(items, normalizeCoverageServiceType(serviceLine)),
    map: {
      available: itemsWithGeometry.length > 0,
      center: report.mapCenter || null,
      markers: itemsWithGeometry.map((item) => ({
        id: `marker_${item.id}`,
        coverageItemId: item.id,
        label: item.markerLabel,
        status: item.status,
        geometry: item.geometry,
      })),
      polygons: [],
      lines: [],
    },
    groups: [{ serviceLine, title, items }],
    items,
    settings: {
      showMap: true,
      showList: true,
      showSummaryCounts: true,
      defaultLayout: 'split',
    },
  };
}

export function coverageAriaLabel(location) {
  const name = location.areaName || location.name || 'Service area';
  const detail = [
    location.statusLabel || location.customerStatusLabel || coverageStatusConfig(location.status).label,
    location.customerDescription,
    ...coverageSummaryParts(location, normalizeCoverageServiceType(location.serviceType)),
  ].filter(Boolean).join(', ');
  return `${location.markerLabel ? `${location.markerLabel}. ` : ''}${name}: ${detail}`;
}

export function coverageZoneKey(item, fallbackIndex = null) {
  if (!item) return null;
  const scope = item.serviceLine ? `${item.serviceLine}::` : '';
  if (item.markerLabel) return `${scope}marker:${item.markerLabel}|${item.areaName || ''}`;
  if (item.id) return `${scope}id:${item.id}`;
  if (fallbackIndex != null) return `${scope}idx:${fallbackIndex}`;
  return null;
}

export const COVERAGE_TONE_SEVERITY = {
  red: 5,
  orange: 4,
  'light-green': 3,
  blue: 2,
  gray: 1,
  green: 0,
};

export function coverageItemSeverity(item) {
  if (!item) return -1;
  const tone = coverageStatusConfig(item.status).tone;
  return COVERAGE_TONE_SEVERITY[tone] ?? 0;
}

export function pickRepresentativeCoverageItem(items) {
  if (!Array.isArray(items) || !items.length) return null;
  let best = items[0];
  let bestSeverity = coverageItemSeverity(best);
  for (let i = 1; i < items.length; i += 1) {
    const candidate = items[i];
    const sev = coverageItemSeverity(candidate);
    if (sev > bestSeverity) {
      best = candidate;
      bestSeverity = sev;
    }
  }
  return best;
}

export function tracedVariantFallback(traced, serviceLine) {
  if (traced?.variant) return traced.variant;
  if (traced?.captureMode === 'yard') return 'outline';
  return serviceLine === 'lawn' ? 'outline' : 'spray';
}
