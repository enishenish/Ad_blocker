export interface ShieldIconProps {
  size?: number;
}

export function ShieldIcon({ size = 20 }: ShieldIconProps) {
  return (
    <span className="shield-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width={size} height={size} fill="none">
        <path
          d="M12 2.5L4.5 5.6V11.8C4.5 16.7 7.7 21.1 12 22.5C16.3 21.1 19.5 16.7 19.5 11.8V5.6L12 2.5Z"
          fill="currentColor"
        />
        <path
          className="shield-check"
          d="M9.2 12.2L11.2 14.2L15.2 9.8"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}
