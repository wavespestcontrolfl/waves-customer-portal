// admin-ui-standard: v1
import React from "react";
import { SourceLabel } from "../../../components/admin/brandMarks";
import { Button } from "../../../components/ui";
import { platformLabel } from "./labels";

export default function PickSites({ sites, picked, onChange }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))] gap-2" role="group" aria-label="Post to">
      {sites.map((site) => (
        <Button key={site} aria-pressed={picked.includes(site)} className="!px-2"
          onClick={() => onChange(picked.includes(site) ? picked.filter((one) => one !== site) : [...picked, site])}>
          <SourceLabel kind={site}>{platformLabel(site)}</SourceLabel>
        </Button>
      ))}
    </div>
  );
}
