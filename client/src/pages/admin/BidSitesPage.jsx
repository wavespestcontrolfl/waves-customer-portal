// admin-ui-standard: v1
import { ActionFeedback, Card, CardBody, UiSurface } from "../../components/ui";
import { buttonStyles } from "../../components/ui/Button";
import { BrandLogo } from "../../components/admin/BrandLogo";
import KeptRows from "../../components/admin/KeptRows";
import useKeptRead from "../../hooks/useKeptRead";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDateOnly } from "../../lib/timezone";

// Bids > Sites: the sites that agencies and builders post bids on, the ones still to sign up for first. Signed up and the
// last email are read from our mailbox (server/services/bid-desk/sites.js).
const readSites = async () => {
  const res = await adminFetch("/admin/bid-desk/sites");
  if (!res.ok) throw new Error("The bid sites did not load.");
  return res.json();
};
const dayText = (value) => formatETDateOnly(value, { month: "short", day: "numeric" });

function SiteRow({ site }) {
  return (
    <li className="flex items-center gap-3 border-0 border-t border-solid border-zinc-200 py-3 first:border-t-0">
      <BrandLogo name={site.name} logo={site.logo} />
      <div className="min-w-0 flex-1">
        <div className="text-ui-body font-medium text-zinc-900">{site.name}</div>
        {site.covers && <div className="text-ui-body text-ink-secondary">{site.covers}</div>}
        {site.quiet && <div className="text-ui-body text-alert-fg">No email since {dayText(site.last)}</div>}
      </div>
      {site.signedUp
        ? site.last && !site.quiet && <div className="whitespace-nowrap text-ui-body text-ink-secondary">Last {site.key === "sam" ? "bid" : "email"} {dayText(site.last)}</div>
        : <a href={site.url} target="_blank" rel="noreferrer" aria-label={`Sign up at ${site.name}`} className={buttonStyles({ density: "comfortable", className: "shrink-0 no-underline" })}>Sign up</a>}
    </li>
  );
}

function SiteList({ title, sites }) {
  if (!sites.length) return null;
  return (
    <section className="mb-5">
      <h2 className="mb-2 text-ui-heading font-medium text-zinc-900">{title}</h2>
      <Card><CardBody className="p-0"><ul className="m-0 list-none p-0">{sites.map((site) => <SiteRow key={site.key} site={site} />)}</ul></CardBody></Card>
    </section>
  );
}

export default function BidSitesPage() {
  const read = useKeptRead("bid-sites", readSites, { anyWidth: true });
  const sites = read.value?.sites || [];
  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      <KeptRows read={read} what="bid sites" failed={(why, retry) => <ActionFeedback error onRetry={retry} className="mb-3">{why}</ActionFeedback>}>
        <SiteList title="Not signed up" sites={sites.filter((site) => !site.signedUp)} />
        <SiteList title="Signed up" sites={sites.filter((site) => site.signedUp)} />
      </KeptRows>
    </UiSurface>
  );
}
