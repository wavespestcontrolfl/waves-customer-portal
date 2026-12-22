// admin-ui-standard: v1
import React, { useState } from "react";
import { cn } from "../ui";
import { brandLogo } from "../../lib/brandLogos";
import { makerLogo } from "../../lib/makerBrands";
import { payeeLogo } from "../../lib/moneyBrands";

// `website` is the vendor's own site, never a product or price page (that can be another store).
// A brand's logo on a white tile, or its first letter when there is no logo or
// the file does not load. Always beside the written name, so it is hidden from
// screen readers. Sizes: sm 20px in text and tables, md 28px, lg 40px on cards.
export function BrandLogo({ name, website, logo, size = "lg" }) {
  const src = logo || brandLogo({ name, website });
  const [failedSrc, setFailedSrc] = useState(null);
  return (
    <span className={cn("waves-brand-logo", `waves-brand-logo-${size}`)} aria-hidden="true">
      {src && src !== failedSrc ? (
        <img src={src} alt="" onError={() => setFailedSrc(src)} />
      ) : (
        <span>{(name || "?").trim().charAt(0).toUpperCase()}</span>
      )}
    </span>
  );
}

// The logo and the name on one line, for tables and lists.
export function BrandName({ name, website }) {
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-2 align-middle">
      <BrandLogo name={name} website={website} size="sm" />
      <span className="min-w-0 break-words">{name}</span>
    </span>
  );
}

// The logo when there is one, else only the text: a person or an unknown company never gets a letter tile.
function KnownName({ logo, children }) {
  if (!logo) return children;
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-2 align-middle">
      <BrandLogo logo={logo} size="sm" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </span>
  );
}

// A payee on the money screens. `of` is the vendor's name or the bank's text.
export function PayeeName({ of, children = of }) {
  return <KnownName logo={payeeLogo(of)}>{children}</KnownName>;
}

// Who makes a product, a machine or a sprinkler timer. `of` is the maker's name, or text that opens with it.
export function MakerName({ of, children = of }) {
  return <KnownName logo={makerLogo(of)}>{children}</KnownName>;
}
