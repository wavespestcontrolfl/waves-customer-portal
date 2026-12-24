import { SearchInput, cn } from "../../components/ui";
import MobileListFilters from "../../components/admin/MobileListFilters";
import useIsMobile from "../../hooks/useIsMobile";

// admin-ui-standard: v1
// Search comes first on both Equipment lists. On a phone the filters sit
// behind one Filters control (none when there is nothing to filter); on a wide screen they sit beside the search box.
export default function EquipmentListFilters({ search, onSearch, activeCount, onClear, className = "mb-3", children }) {
  const mobile = useIsMobile();
  if (mobile && children) {
    return <MobileListFilters className={className} searchLabel="Search equipment" search={search} onSearchChange={onSearch} activeFilterCount={activeCount} onClearFilters={onClear}>
        {children}
      </MobileListFilters>;
  }
  return <div className={cn("flex flex-wrap items-end gap-3", className)}>
      <SearchInput aria-label="Search equipment" value={search} onChange={event => onSearch(event.target.value)} className="min-w-[200px] flex-[1_1_240px]" />
      {children}
    </div>;
}

// Every word typed must appear in one of the named fields of the row.
export function matchesEquipmentSearch(row, search, fields) {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  return words.every(word => fields.some(key => String(row[key] ?? "").toLowerCase().includes(word)));
}

export const vehicleLabel = v => [v.asset_tag, v.name].filter(Boolean).join(" · ");
