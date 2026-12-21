// Shared by Day, 5-Day, Week and the route list. Active colors always
// carry white text, even when dark mode makes the navigation blues lighter.
export function statusBlockClasses(status) {
  switch (status) {
    case 'completed': return 'bg-zinc-200 text-zinc-700';
    case 'skipped':   return 'bg-alert-bg text-alert-fg';
    default:          return 'text-white';
  }
}

export function statusBlockFill(status) {
  switch (status) {
    case 'en_route':  return 'var(--visit-en-route, #1b2c5b)';
    case 'on_site':   return 'var(--visit-on-site, #065f46)';
    case 'completed': return null;
    case 'skipped':   return 'var(--visit-skipped, #fff1f2)';
    default:          return 'var(--visit-booked, #065a8c)';
  }
}
