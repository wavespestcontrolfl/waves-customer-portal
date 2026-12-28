// admin-ui-standard: v1
import { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';

// The eye that shows or hides a password. Inline styles, because the sign-in pages load outside the admin shell.
export function PasswordEye({ shown, onClick, style, ...rest }) {
  const Icon = shown ? EyeOff : Eye;
  return (
    <button type="button" onClick={onClick} aria-label={shown ? 'Hide password' : 'Show password'} aria-pressed={shown}
      style={{ width: 48, minHeight: 44, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', ...style }}
      {...rest}>
      <Icon size={20} aria-hidden />
    </button>
  );
}

// A box for typing a password, with the eye inside it. Shown text is still a password, so nothing may correct or spell-check it.
export function PasswordBox({ as: Box = 'input', style, gap = 0, ...input }) {
  const [shown, setShown] = useState(false);
  return (
    <div style={{ position: 'relative', marginBottom: gap }}>
      <Box autoCapitalize="none" autoCorrect="off" spellCheck={false} {...input} type={shown ? 'text' : 'password'} style={{ ...style, paddingRight: 48 }} />
      <PasswordEye shown={shown} onClick={() => setShown((on) => !on)} style={{ position: 'absolute', top: 0, right: 0, height: '100%' }} />
    </div>
  );
}
