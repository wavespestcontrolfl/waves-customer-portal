/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  corePlugins: {
    preflight: false, // Don't reset browser defaults — the portal uses inline styles
  },
  theme: {
    extend: {
      colors: {
        waves: {
          blue: '#0A7EC2',
          'blue-dark': '#065A8C',
          'blue-deeper': '#04395E',
          'blue-light': '#E8F4FC',
          'blue-50': '#F0F7FC',
          red: '#C0392B',
          'red-light': '#FDECEA',
          gold: '#F0A500',
          'gold-light': '#FEF7E0',
          // theme-doc.js document tokens (customer doc/marketing pages).
          // 'blue-deeper' above already carries the canonical glass navy
          // #04395E — reuse it, do not add a duplicate ink key.
          page: '#FAF8F3', // DOC.page warm page wash
          success: '#047857', // DOC.success
          'success-bg': '#F0FDF4', // DOC.successBg
          'success-border': '#BBF7D0', // DOC.successBorder
        },
        zinc: {
          50: '#FAFAFA',
          100: '#F4F4F5',
          200: '#E4E4E7',
          300: '#D4D4D8',
          400: '#A1A1AA',
          500: '#71717A',
          600: '#52525B',
          700: '#3F3F46',
          800: '#27272A',
          900: '#18181B',
          950: '#09090B',
        },
        alert: {
          bg: '#FCEBEB',
          fg: '#C8312F',
          hover: '#A32D2D',
        },
        // Warning, not alert. `alert` red is reserved for genuine alerts, so a
        // degraded-but-working state had no token and migrated surfaces were
        // dropping to neutral — indistinguishable from unknown. The legacy `D`
        // palettes already paint these amber (#FEF3C7 on #A16207); the fg is
        // darkened to amber-800 so 11-14px badge text clears AA on the amber
        // ground (6.15:1, where alert sits at 4.63:1 and #A16207 only reached
        // 4.42:1).
        warn: {
          bg: '#FEF3C7',
          fg: '#854D0E',
        },
        surface: {
          // The page's own color, in the light and the dark admin theme. Outside the admin app the token is not set.
          page: 'var(--surface-page, #FAFAFA)',
          card: '#FFFFFF',
          hover: '#F4F4F5',
          sunken: '#F4F4F5',
        },
        ink: {
          primary: '#18181B',
          secondary: '#52525B',
          tertiary: '#71717A',
          disabled: '#A1A1AA',
        },
      },
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      },
      fontWeight: {
        normal: '400',
        medium: '500',
        bold: '700',
      },
      fontSize: {
        'ui-body': ['var(--ui-body-size, 14px)', { lineHeight: 'var(--ui-copy-leading, 1.55)' }],
        'ui-label': ['var(--ui-label-size, 14px)', { lineHeight: 'var(--ui-copy-leading, 1.55)' }],
        'ui-caption': ['var(--ui-caption-size, 14px)', { lineHeight: 'var(--ui-copy-leading, 1.55)' }],
        'ui-field': ['var(--ui-field-size, 16px)', { lineHeight: '1.5' }],
        '11': ['11px', { lineHeight: '1.4' }],
        '12': ['12px', { lineHeight: '1.4' }],
        '13': ['13px', { lineHeight: '1.5' }],
        '14': ['14px', { lineHeight: '1.5' }],
        '16': ['16px', { lineHeight: '1.5' }],
        '18': ['18px', { lineHeight: '1.4' }],
        '22': ['22px', { lineHeight: '1.3' }],
        '28': ['28px', { lineHeight: '1.25' }],
      },
      letterSpacing: {
        display: '-0.02em',
        h1: '-0.015em',
        tight: '-0.01em',
        normal: '0',
        label: '0.06em',
      },
      // Admin screens set the --corner-* values (admin-waves.css): 10px controls,
      // 14px panels. Everywhere else the variable is not set and the size after it applies.
      borderRadius: {
        DEFAULT: 'var(--corner-control, 0.25rem)',
        xs: 'var(--corner-control, 3px)',
        sm: 'var(--corner-control, 4px)',
        md: 'var(--corner-panel, 6px)',
        lg: 'var(--corner-panel, 8px)',
      },
      borderWidth: {
        hairline: '0.5px',
      },
      ringWidth: {
        focus: '2px',
      },
    },
  },
  plugins: [],
};
