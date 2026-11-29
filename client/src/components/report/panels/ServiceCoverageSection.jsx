import { useMemo, useState } from 'react';
import { resolveApiAssetUrl } from '../../../utils/apiAssetUrl';
import TracedTreatmentZoneMap from './tracedMapPanel';
import {
  applicationProductName,
  applicationZoneIds,
  formatDate,
  formatEnumLabel,
  uniqueStrings,
} from './reportPanelUtils';
import {
  COVERAGE_VIEWBOX,
  DEFAULT_SERVICE_COVERAGE_COPY,
  EVIDENCE_COPY,
  buildCoverageProjection,
  coverageAriaLabel,
  coverageDisplayLocation,
  coverageGeometryCenter,
  coverageImageDisplayLocation,
  coverageLegendItems,
  coverageLinePath,
  coverageMarkerText,
  coveragePolygonPath,
  coverageStatusConfig,
  coverageZoneKey,
  hasRenderableCoverageGeometry,
  normalizeCoverageServiceType,
  pickRepresentativeCoverageItem,
  projectCoveragePoint,
} from './serviceCoverageModel';

function CoverageMapGeometry({ location, projection, active = false, onActivate }) {
  const geometry = location.geometry;
  const config = coverageStatusConfig(location.status);
  const toneClass = `status-${config.tone}`;
  const label = coverageAriaLabel(location);
  const center = coverageGeometryCenter(geometry, projection);
  const name = location.areaName || location.name || 'Service area';
  const labelText = location.status === 'skipped' || location.status === 'inaccessible'
    ? `${name} skipped`
    : location.status === 'activity_found'
      ? 'Activity noted'
      : location.status === 'entry_point_found'
        ? 'Entry point'
        : name;
  const activateProps = {
    tabIndex: 0,
    role: 'button',
    'aria-label': label,
    'aria-pressed': active ? 'true' : 'false',
    onClick: () => onActivate?.(location.id),
    onFocus: () => onActivate?.(location.id),
    onKeyDown: (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onActivate?.(location.id);
      }
    },
  };

  if (geometry.type === 'Polygon') {
    return (
      <g className={`coverage-geometry-group${active ? ' is-active' : ''}`} {...activateProps}>
        <path className={`coverage-area ${toneClass} status-${location.status}`} d={coveragePolygonPath(geometry.coordinates || [], projection)}>
          <title>{label}</title>
        </path>
        {center && <text x={center.x} y={center.y} className="coverage-map-label">{location.markerLabel || labelText}</text>}
      </g>
    );
  }
  if (geometry.type === 'MultiPolygon') {
    return (
      <g className={`coverage-geometry-group${active ? ' is-active' : ''}`} {...activateProps}>
        {(geometry.coordinates || []).map((polygon, index) => (
          <path key={`${location.id}-poly-${index}`} className={`coverage-area ${toneClass} status-${location.status}`} d={coveragePolygonPath(polygon, projection)}>
            <title>{label}</title>
          </path>
        ))}
        {center && <text x={center.x} y={center.y} className="coverage-map-label">{location.markerLabel || labelText}</text>}
      </g>
    );
  }
  if (geometry.type === 'LineString') {
    return (
      <g className={`coverage-geometry-group${active ? ' is-active' : ''}`} {...activateProps}>
        <path className={`coverage-line ${toneClass} status-${location.status}`} d={coverageLinePath(geometry.coordinates || [], projection)}>
          <title>{label}</title>
        </path>
        {center && <text x={center.x} y={center.y - 10} className="coverage-map-label">{location.markerLabel || labelText}</text>}
      </g>
    );
  }
  if (geometry.type === 'MultiLineString') {
    return (
      <g className={`coverage-geometry-group${active ? ' is-active' : ''}`} {...activateProps}>
        {(geometry.coordinates || []).map((line, index) => (
          <path key={`${location.id}-line-${index}`} className={`coverage-line ${toneClass} status-${location.status}`} d={coverageLinePath(line, projection)}>
            <title>{label}</title>
          </path>
        ))}
        {center && <text x={center.x} y={center.y - 10} className="coverage-map-label">{location.markerLabel || labelText}</text>}
      </g>
    );
  }
  if (geometry.type === 'Point') {
    const point = projectCoveragePoint(geometry.coordinates || [0, 0], projection);
    return (
      <g className={`coverage-marker ${toneClass} status-${location.status}${active ? ' is-active' : ''}`} transform={`translate(${point.x} ${point.y})`} {...activateProps}>
        <title>{label}</title>
        <circle r="16" className="coverage-marker-outer" />
        <circle r="12" className="coverage-marker-inner" />
        <text y="4.5" textAnchor="middle" className="coverage-marker-text">{location.markerLabel || coverageMarkerText(location.status)}</text>
        <text x="16" y="4" className="coverage-map-label coverage-point-label">{labelText}</text>
      </g>
    );
  }
  return null;
}

function ServiceCoverageMap({
  coverage,
  evidenceLevel,
  mapBackgroundUrl,
  mapAttribution,
  activeItemId,
  onActivate,
  hasStatusText = true,
}) {
  const normalizedServiceType = normalizeCoverageServiceType(coverage?.serviceLine);
  const locations = Array.isArray(coverage?.items) ? coverage.items : [];
  const imageLocations = locations.map(coverageImageDisplayLocation);
  const imageRenderableCount = imageLocations.filter(hasRenderableCoverageGeometry).length;
  const canUseImageGeometry = Boolean(mapBackgroundUrl)
    && imageRenderableCount > 0
    && locations.every((location) => (
      !hasRenderableCoverageGeometry(location)
      || hasRenderableCoverageGeometry(coverageImageDisplayLocation(location))
    ));
  const activeMapBackgroundUrl = canUseImageGeometry ? resolveApiAssetUrl(mapBackgroundUrl) : null;
  const displayLocations = useMemo(
    () => locations.map((location) => coverageDisplayLocation(location, canUseImageGeometry)),
    [locations, canUseImageGeometry],
  );
  const renderableLocations = displayLocations.filter(hasRenderableCoverageGeometry);
  const mapLocations = useMemo(() => {
    const order = [];
    const byKey = new Map();
    renderableLocations.forEach((loc, idx) => {
      const key = coverageZoneKey(loc, idx);
      if (!key) return;
      if (byKey.has(key)) {
        byKey.get(key).push(loc);
      } else {
        order.push(key);
        byKey.set(key, [loc]);
      }
    });
    return order.map((key) => pickRepresentativeCoverageItem(byKey.get(key)));
  }, [renderableLocations]);
  const projection = useMemo(() => buildCoverageProjection(mapLocations), [mapLocations]);
  const legend = Array.isArray(coverage?.legend) && coverage.legend.length
    ? coverage.legend.map((entry) => {
      const config = coverageStatusConfig(entry.key);
      return {
        key: entry.key,
        tone: entry.tone || config.tone,
        Icon: entry.Icon || config.Icon,
        label: entry.label || config.label,
      };
    })
    : coverageLegendItems(locations, normalizedServiceType);
  const evidenceNote = EVIDENCE_COPY[evidenceLevel]
    || EVIDENCE_COPY[locations.find((location) => EVIDENCE_COPY[location.evidenceLevel])?.evidenceLevel];
  if (!coverage?.map?.available || !locations.length) return null;

  return (
    <div className="service-coverage-map-panel">
      <div
        className={`service-coverage-map${activeMapBackgroundUrl ? ' has-map-image' : ''}`}
        style={activeMapBackgroundUrl ? { '--coverage-map-image': `url("${activeMapBackgroundUrl}")` } : undefined}
      >
        {projection && renderableLocations.length ? (
          <svg
            role="img"
            aria-label="Service coverage map showing technician-marked service coverage"
            viewBox={`0 0 ${COVERAGE_VIEWBOX.width} ${COVERAGE_VIEWBOX.height}`}
            className="coverage-map-svg"
          >
            <defs>
              <pattern id="coverage-grid" width="24" height="24" patternUnits="userSpaceOnUse">
                <path d="M24 0H0V24" className="coverage-grid-line" />
              </pattern>
              <pattern id="coverage-partial-pattern" width="9" height="9" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <rect width="9" height="9" className="coverage-partial-bg" />
                <line x1="0" y1="0" x2="0" y2="9" className="coverage-partial-line" />
              </pattern>
            </defs>
            <rect width={COVERAGE_VIEWBOX.width} height={COVERAGE_VIEWBOX.height} className="coverage-map-base" />
            {!activeMapBackgroundUrl && (
              <>
                <rect x="36" y="30" width="568" height="280" rx="12" className="coverage-map-lot" />
                <rect x="248" y="124" width="144" height="92" rx="5" className="coverage-map-structure" />
                <rect x="392" y="146" width="64" height="70" rx="4" className="coverage-map-structure coverage-map-garage" />
                <path d="M456 217L512 310" className="coverage-map-drive" />
              </>
            )}
            {mapLocations.map((location) => (
              <CoverageMapGeometry
                key={location.id || `${location.areaName || location.name}-${location.status}`}
                location={location}
                projection={projection}
                active={activeItemId === location.id}
                onActivate={onActivate}
              />
            ))}
          </svg>
        ) : (
          <div className="coverage-empty-state coverage-empty-state-map">Map geometry is not available for these locations.</div>
        )}
        {activeMapBackgroundUrl && mapAttribution && <div className="map-attribution coverage-map-attribution">{mapAttribution}</div>}
      </div>

      {!hasStatusText && legend.length > 0 && (
        <div className="coverage-legend" aria-label="Service coverage legend">
          {legend.map(({ key, label, tone, Icon }) => (
            <div className={`coverage-legend-item status-${tone}`} key={key}>
              <span className="coverage-legend-swatch" aria-hidden="true"><Icon size={14} strokeWidth={2} /></span>
              <span>{label}</span>
            </div>
          ))}
        </div>
      )}

      {evidenceNote && <p className="coverage-evidence-note">{evidenceNote}</p>}
    </div>
  );
}

function ServiceCoverageSummary({ summary = {} }) {
  const rows = [
    ['Completed', summary.completedCount || 0, 'green'],
    ['Inspected', summary.inspectedCount || 0, 'blue'],
    ['Inaccessible', summary.inaccessibleCount || 0, 'orange'],
    ['Needs Attention', summary.needsAttentionCount || 0, 'orange'],
    ['Skipped', summary.skippedCount || 0, 'orange'],
  ].filter(([, value]) => value > 0);
  if (!rows.length) return null;
  return (
    <div className="service-coverage-summary" aria-label="Service coverage summary">
      {rows.map(([label, value, tone]) => (
        <div className={`service-coverage-chip status-${tone}`} key={label}>
          <span>{label}</span>
          <strong>{value}</strong>
        </div>
      ))}
    </div>
  );
}

function productNamesForCoverageItem(item = {}, applications = []) {
  const itemZoneId = String(item.zoneId || item.zone_id || '');
  if (!itemZoneId) return [];
  return uniqueStrings((applications || [])
    .filter((app) => applicationZoneIds(app).includes(itemZoneId))
    .map((app) => applicationProductName(app)))
    .slice(0, 4);
}

function mergeCoverageItemsByMarker(items, applications) {
  const order = [];
  const byKey = new Map();
  items.forEach((item, idx) => {
    const key = coverageZoneKey(item, idx);
    if (!key) return;
    if (byKey.has(key)) {
      byKey.get(key).rawItems.push(item);
    } else {
      order.push(key);
      byKey.set(key, {
        key,
        markerLabel: item.markerLabel,
        areaName: item.areaName,
        rawItems: [item],
      });
    }
  });
  return order.map((key) => {
    const zone = byKey.get(key);
    const representative = pickRepresentativeCoverageItem(zone.rawItems);
    const entries = zone.rawItems.map((item) => {
      const config = coverageStatusConfig(item.status);
      return {
        id: item.id,
        status: item.status,
        tone: config.tone,
        statusLabel: item.customerStatusLabel || item.statusLabel || config.label,
        description: item.customerDescription,
        products: productNamesForCoverageItem(item, applications),
      };
    });
    return {
      key: zone.key,
      markerLabel: zone.markerLabel,
      areaName: zone.areaName,
      firstItemId: representative ? representative.id : zone.rawItems[0].id,
      entries,
    };
  });
}

function ServiceCoverageList({ coverage, activeItemId, onActivate, applications = [] }) {
  const groups = Array.isArray(coverage?.groups) && coverage.groups.length
    ? coverage.groups
    : [{ serviceLine: coverage?.serviceLine, items: coverage?.items || [] }];
  const showGroupTitles = groups.length > 1;

  return (
    <div className="service-coverage-list" aria-label="Service coverage areas">
      {groups.map((group) => {
        const merged = mergeCoverageItemsByMarker(group.items || [], applications);
        return (
          <div className="service-coverage-list-group" key={group.serviceLine || group.title || 'coverage'}>
            {showGroupTitles && <h3>{group.title || formatEnumLabel(group.serviceLine)}</h3>}
            {merged.map((zone) => {
              const isActive = zone.entries.some((entry) => entry.id === activeItemId);
              const allProducts = Array.from(new Set(zone.entries.flatMap((entry) => entry.products)));
              return (
                <article
                  className={`coverage-summary-row zone-service-row service-coverage-item${isActive ? ' is-active' : ''}`}
                  key={zone.key}
                  onClick={() => onActivate(zone.firstItemId)}
                >
                  <div className="zone-service-identity">
                    <span className="zone-letter-badge" aria-label={zone.markerLabel ? `Coverage marker ${zone.markerLabel}` : 'Service coverage marker'}>
                      {zone.markerLabel}
                    </span>
                    <div className="zone-service-copy">
                      <h3>
                        <button
                          type="button"
                          className="zone-activate-button"
                          aria-pressed={isActive ? 'true' : 'false'}
                          onClick={() => onActivate(zone.firstItemId)}
                        >
                          {zone.areaName}
                        </button>
                      </h3>
                      {zone.entries.map((entry) => (
                        <p key={`desc-${entry.id}`} className="zone-status-description">
                          {entry.description}
                        </p>
                      ))}
                      {allProducts.length > 0 && (
                        <div className="coverage-product-line">
                          Products used: {allProducts.join(' · ')}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="zone-status-chips">
                    {zone.entries.map((entry) => (
                      <span
                        key={entry.id}
                        className={`coverage-status-chip zone-status-chip status-${entry.tone}`}
                      >
                        {entry.statusLabel}
                      </span>
                    ))}
                  </div>
                </article>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

export function ServiceCoverageCard({
  coverage,
  evidenceLevel,
  mapBackgroundUrl,
  mapAttribution,
  live = true,
  tracedMap = null,
  tracedVariant = 'spray',
  applications = [],
}) {
  const [activeItemId, setActiveItemId] = useState(null);
  const items = Array.isArray(coverage?.items) ? coverage.items : [];
  const initialActiveId = useMemo(() => {
    if (!items.length) return null;
    const firstKey = coverageZoneKey(items[0], 0);
    if (!firstKey) return items[0]?.id || null;
    const zoneItems = items.filter((item, idx) => coverageZoneKey(item, idx) === firstKey);
    const representative = pickRepresentativeCoverageItem(zoneItems);
    return representative?.id || items[0]?.id || null;
  }, [items]);

  const covEnabled = Boolean(coverage?.enabled);
  const showTraced = Boolean(tracedMap?.snapshotUrl);
  if (!covEnabled && !showTraced) return null;

  const showSummary = covEnabled && coverage.settings?.showSummaryCounts !== false;
  const showList = covEnabled && coverage.settings?.showList !== false && items.length > 0;
  const showMap = showTraced
    || (covEnabled && coverage.settings?.showMap !== false && coverage.map?.available);
  const activeId = activeItemId || initialActiveId;
  const meta = [
    coverage?.address,
    coverage?.serviceDate ? formatDate(coverage.serviceDate) : null,
  ].filter(Boolean);

  if (!showList && !showMap) {
    return (
      <section data-glass="card" className="sr-section service-coverage-section" id="service-coverage">
        <span id="areas-serviced" className="legacy-section-anchor" aria-hidden="true" />
        <span id="service-coverage-map" className="legacy-section-anchor" aria-hidden="true" />
        <h2>{coverage?.title || 'Service Area Map'}</h2>
        <div className="coverage-empty-state">{coverage?.unavailableText || 'Service coverage details were not recorded for this visit.'}</div>
      </section>
    );
  }

  return (
    <section data-glass="card" className="sr-section service-coverage-section unified-service-coverage" id="service-coverage">
      <span id="areas-serviced" className="legacy-section-anchor" aria-hidden="true" />
      <span id="service-coverage-map" className="legacy-section-anchor" aria-hidden="true" />
      <div className="coverage-section-header">
        <div>
          <h2>{coverage?.title || 'Service Area Map'}</h2>
          <p className="map-context-copy">{coverage?.intro || coverage?.introText || DEFAULT_SERVICE_COVERAGE_COPY.introByServiceLine.default}</p>
        </div>
        {meta.length > 0 && (
          <div className="coverage-map-meta" aria-label="Service coverage context">
            {meta.map((item) => <span key={item}>{item}</span>)}
          </div>
        )}
      </div>

      {showSummary && !showTraced && <ServiceCoverageSummary summary={coverage.summary} />}

      {showMap || showList ? (
        <div className={`service-coverage-card-grid${showMap ? ' has-map' : ' list-only'}${showList ? ' has-list' : ' map-only'}${showTraced ? ' traced-stacked' : ''}`}>
          {showMap ? (
            showTraced ? (
              <TracedTreatmentZoneMap traced={tracedMap} live={live} variant={tracedVariant} />
            ) : (
              <ServiceCoverageMap
                coverage={coverage}
                evidenceLevel={evidenceLevel}
                mapBackgroundUrl={mapBackgroundUrl}
                mapAttribution={mapAttribution}
                activeItemId={activeId}
                onActivate={setActiveItemId}
                hasStatusText={showList}
              />
            )
          ) : (
            <p className="coverage-map-unavailable">Coverage map was not recorded for this visit.</p>
          )}
          {showList ? (
            <ServiceCoverageList
              coverage={coverage}
              activeItemId={activeId}
              onActivate={setActiveItemId}
              applications={applications}
            />
          ) : (
            <p className="coverage-map-unavailable">Technician-marked coverage is shown on the map.</p>
          )}
        </div>
      ) : null}

      <p className="map-footnote">{coverage?.disclaimer || DEFAULT_SERVICE_COVERAGE_COPY.disclaimerText}</p>
    </section>
  );
}

export default ServiceCoverageCard;
