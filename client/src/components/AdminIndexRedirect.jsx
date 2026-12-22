import { Navigate, useOutletContext } from 'react-router-dom';
import useAdminNavigation from '../hooks/useAdminNavigation';
import useIsMobile from '../hooks/useIsMobile';
import { FIELD_VIEW_LANDING_STATE, TECHNICIAN_HOME } from '../lib/fieldView';
import { readLastAdminRoute } from '../lib/lastAdminRoute';

// /admin lands:
// - technicians on Schedule (a dashboard route would 403)
// - admins with Field view on -> Today (marked as Field view landing)
// - admins on a phone -> their last active route (within 4h) or Schedule
// - admins on desktop (or other roles) -> Dashboard
export default function AdminIndexRedirect() {
  const user = useOutletContext()?.user;
  const role = user?.role;
  const fieldView = useAdminNavigation()?.fieldView === true;
  const isMobile = useIsMobile();

  if (role === 'technician') return <Navigate to={TECHNICIAN_HOME} replace />;
  if (fieldView) return <Navigate to="today" replace state={FIELD_VIEW_LANDING_STATE} />;
  if (role === 'admin' && isMobile) {
    const restored = readLastAdminRoute(user?.id, role);
    if (restored) return <Navigate to={restored} replace />;
    return <Navigate to="schedule" replace />;
  }
  return <Navigate to="dashboard" replace />;
}
