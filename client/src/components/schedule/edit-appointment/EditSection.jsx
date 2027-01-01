// admin-ui-standard: v1
import { Card, UiSurface } from '../../ui';

// One block of Edit appointment. The tabs at the top jump to `section`, and the heading takes the focus.
export function EditSection({ section, title, className = '', children }) {
  return (
    <UiSurface as="section" density="comfortable" aria-label={title} className={`mb-4 min-w-0 ${className}`}>
      <Card className="space-y-4 p-4">
        <h2 data-editor-section={section} tabIndex={-1} className="m-0 text-18 font-medium text-ink-primary">{title}</h2>
        {children}
      </Card>
    </UiSurface>
  );
}
