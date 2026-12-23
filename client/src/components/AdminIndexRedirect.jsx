import { Navigate, useOutletContext } from 'react-router-dom';
import useIsMobile from '../hooks/useIsMobile';
import { FIELD_VIEW_LANDING_STATE, TECHNICIAN_HOME } from '../lib/fieldView';
import { readLastAdminRoute } from '../lib/lastAdminRoute';

// /admin lands:
// - technicians, and admins in Field view, on Schedule (a dashboard route would 403)
// - admins on a phone -> their last active route (within 4h) or Schedule
// - admins on desktop (or other roles) -> Dashboard
export default function AdminIndexRedirect() {
  const user = useOutletContext()?.user;
  const role = user?.role;
  const isMobile = useIsMobile();

  if (role === 'technician') return <Navigate to={TECHNICIAN_HOME} replace state={user.fieldView ? FIELD_VIEW_LANDING_STATE : undefined} />;
  if (role === 'admin' && isMobile) {
    const restored = readLastAdminRoute(user?.id, role);
    if (restored) return <Navigate to={restored} replace />;
    return <Navigate to="schedule" replace />;
  }
  return <Navigate to="dashboard" replace />;
}
