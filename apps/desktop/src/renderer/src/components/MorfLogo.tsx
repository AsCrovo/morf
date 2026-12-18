/**
 * Crisp geometric SVG brand mark for Morf.
 * Designed on a 24x24 grid so edges align cleanly at 18-20px in both dark and light themes.
 */
export function MorfLogo({ size = 18 }: { size?: number }): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className="shrink-0"
    >
      <rect
        x="2"
        y="2"
        width="20"
        height="20"
        rx="5.5"
        fill="var(--morf-accent)"
      />
      <path
        d="M6.5 16.5V7.75L12 12.75L17.5 7.75V16.5"
        stroke="var(--morf-accent-contrast)"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle
        cx="12"
        cy="16.25"
        r="1.35"
        fill="var(--morf-cyan)"
      />
    </svg>
  );
}
