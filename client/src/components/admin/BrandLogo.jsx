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

// The tile and the text on one line; only the text when there is neither a logo nor a `name` for the letter.
function TileName({ logo, name, children }) {
  if (!logo && !name) return children;
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-2 align-middle">
      <BrandLogo logo={logo} name={name} size="sm" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </span>
  );
}

// A payee on the money screens. `of` is the vendor's name or the bank's text.
// No logo, no tile: a payee can be a person, who never gets a letter.
export function PayeeName({ of, children = of }) {
  return <TileName logo={payeeLogo(of)}>{children}</TileName>;
}

const NO_MAKER = /^(another|other|unknown|unbranded|generic|various|none|n\/a)\b/i;

// Who makes a product, a machine or a sprinkler timer: the logo, else the first letter of `of`, the maker's name.
// With no maker on file, `product` (its name) can still find a logo, but never gives a letter.
export function MakerName({ of, product, children = of }) {
  const maker = String(of || "").trim();
  const name = NO_MAKER.test(maker) ? "" : maker;
  return <TileName logo={makerLogo(name || product)} name={name}>{children}</TileName>;
}
