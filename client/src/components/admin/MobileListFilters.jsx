import React, { useId, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Button, SearchInput, cn } from "../ui";

export default function MobileListFilters({
  search,
  onSearchChange,
  searchLabel,
  searchId,
  searchName,
  activeFilterCount = 0,
  onClearFilters,
  disabled = false,
  className,
  children,
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const hasActiveFilters = activeFilterCount > 0;

  return (
    <div data-swipe-free className={cn("space-y-2 min-w-0", className)}>
      <div className="flex items-center gap-2 min-w-0">
        {/* A list with no text search passes no onSearchChange: the Filters button
            stands alone, and searchLabel still names the filter region. */}
        {onSearchChange && (
          <label className="min-w-0 flex-1">
            <span className="sr-only">{searchLabel}</span>
            <SearchInput
              id={searchId}
              name={searchName}
              aria-label={searchLabel}
              value={search}
              disabled={disabled}
              onChange={(event) => onSearchChange(event.target.value)}
            />
          </label>
        )}
        <Button
          type="button"
          density="comfortable"
          disabled={disabled}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={() => setOpen((prev) => !prev)}
          className="shrink-0 gap-1.5"
        >
          <SlidersHorizontal size={16} strokeWidth={1.75} aria-hidden />
          <span>Filters</span>
          {hasActiveFilters ? (
            <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-zinc-900 px-1.5 py-0.5 text-14 font-semibold leading-none text-white u-nums">
              {activeFilterCount}
            </span>
          ) : null}
        </Button>
      </div>
      {hasActiveFilters && onClearFilters ? (
        <div className="flex items-center justify-end">
          <Button
            type="button"
            variant="ghost"
            density="comfortable"
            disabled={disabled}
            onClick={onClearFilters}
          >
            Clear
          </Button>
        </div>
      ) : null}
      {open ? (
        <div
          id={panelId}
          role="region"
          aria-label={`${searchLabel} filters`}
          className="rounded-md border border-zinc-200 bg-zinc-50 p-3"
        >
          <fieldset disabled={disabled} className="m-0 min-w-0 space-y-3 border-0 p-0">
            {children}
          </fieldset>
        </div>
      ) : null}
    </div>
  );
}
