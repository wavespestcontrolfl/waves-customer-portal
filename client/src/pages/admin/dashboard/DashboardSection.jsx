// admin-ui-standard: v1
// Anchor target for the jump nav. The scroll margin clears the sticky nav (md and up), so a jumped-to heading lands
// just under it. On a phone only one section shows and its tab already names it, so the heading is for screen readers.
export default function DashboardSection({ id, title, children }) {
  return (
    <section id={id} aria-label={title} className="mb-6 md:scroll-mt-32">
      <h2 className="mb-3 text-18 font-medium leading-[1.35] text-[var(--waves-navy)] max-md:sr-only">{title}</h2>
      <div className="grid gap-3 [&>*]:min-w-0">{children}</div>
    </section>
  );
}
