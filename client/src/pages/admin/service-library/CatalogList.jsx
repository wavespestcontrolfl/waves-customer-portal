// admin-ui-standard: v1
import { useEffect, useMemo } from "react";
import { ChevronRight } from "lucide-react";
import MobileListFilters from "../../../components/admin/MobileListFilters";
import { Badge, Card, Field, Select } from "../../../components/ui";
import { SERVICE_CATEGORIES } from "../../../constants/serviceCategories";
import { categoryLabel, cleanName, serviceSummary } from "./catalogLabels";
import { categoryOf, groupCatalog, searchCatalog, serviceStatus } from "./catalogSearch";

// Only the categories in use, each with its count.
function CategoryFilter({ services, value, onChange }) {
  const counts = {};
  for (const service of services) counts[categoryOf(service)] = (counts[categoryOf(service)] || 0) + 1;
  return (
    <Field label="Category">
      <Select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">All Categories ({services.length})</option>
        {SERVICE_CATEGORIES.filter(({ value: key }) => counts[key]).map(({ value: key, label }) => (
          <option key={key} value={key}>
            {label} ({counts[key]})
          </option>
        ))}
      </Select>
    </Field>
  );
}

function CatalogRow({ service, onOpen }) {
  // A switched-off or archived service is listed apart from its category, so its row names it.
  const category = serviceStatus(service) === "active" ? "" : `${categoryLabel(categoryOf(service))} · `;
  return (
    <button
      type="button"
      id={`service-${service.id}`}
      onClick={() => onOpen(service.id)}
      className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left hover:bg-[var(--surface-hover)] u-focus-ring"
    >
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2 text-16 font-medium text-ink-primary">
          {cleanName(service)}
          {service.is_waveguard && <Badge tone="accent">WaveGuard</Badge>}
        </span>
        <span className="u-nums mt-1 block text-14 text-ink-secondary">
          {category}
          {serviceSummary(service)}
        </span>
      </span>
      <ChevronRight size={20} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-ink-secondary" />
    </button>
  );
}

export default function CatalogList({ services, loading, failed, search, onSearch, category, onCategory, onOpen, returnTo }) {
  // A category no service has is no filter, so the list always matches the dropdown.
  const chosen = services.some((service) => categoryOf(service) === category) ? category : "";
  const groups = useMemo(
    () => groupCatalog(searchCatalog(services, search).filter((service) => !chosen || categoryOf(service) === chosen)),
    [services, search, chosen],
  );
  // Back from a service: the list shows the same row again, not its top.
  useEffect(() => {
    const row = document.getElementById(`service-${returnTo}`);
    row?.scrollIntoView?.({ block: "center", behavior: "instant" });
    row?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="grid gap-4">
      <MobileListFilters
        search={search}
        onSearchChange={onSearch}
        searchLabel="Search"
        activeFilterCount={chosen ? 1 : 0}
        onClearFilters={() => onCategory("")}
      >
        <CategoryFilter services={services} value={chosen} onChange={onCategory} />
      </MobileListFilters>
      {!failed && !groups.length && (
        <p className="m-0 py-8 text-center text-14 text-ink-secondary" role="status">
          {loading ? "Loading services…" : "No services found"}
        </p>
      )}
      {groups.map((group) => (
        <section key={group.key} aria-labelledby={`catalog-group-${group.key}`}>
          <h2
            id={`catalog-group-${group.key}`}
            className="m-0 mb-2 flex items-baseline justify-between text-14 font-semibold text-ink-primary"
          >
            {group.label}
            <span className="u-nums font-normal text-ink-secondary">{group.services.length}</span>
          </h2>
          <Card className="divide-y divide-hairline divide-zinc-200 overflow-hidden">
            {group.services.map((service) => (
              <CatalogRow key={service.id} service={service} onOpen={onOpen} />
            ))}
          </Card>
        </section>
      ))}
    </div>
  );
}
