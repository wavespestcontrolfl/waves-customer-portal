// admin-ui-standard: v1
// A row (or stack) of big buttons where one is on, shared by Cancel appointment and Quick Move.

export const TEXT_CHOICES = [
  [true, 'Text customer'],
  [false, 'Don\u2019t text'],
];

export default function ChoiceButtons({ label, choices, value, onChange, disabled, className }) {
  return (
    <div role="group" aria-label={label} className={`grid gap-2 ${className}`}>
      {choices.map(([choice, text]) => (
        <button
          key={text}
          type="button"
          aria-pressed={value === choice}
          disabled={disabled}
          onClick={() => onChange(choice)}
          className={`min-h-12 text-balance rounded-[14px] border border-solid px-3 py-2 text-16 font-semibold text-[color:var(--text-primary)] disabled:opacity-50
            ${value === choice ? 'border-[var(--waves-ocean)] bg-[var(--waves-ice)]' : 'border-[var(--border-default)] bg-[var(--surface-primary)]'}`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
