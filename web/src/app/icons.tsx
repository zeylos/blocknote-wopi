import type { ReactNode } from "react";

function Icon({ size = 16, children, className }: { size?: number; children: ReactNode; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

type Props = { size?: number; className?: string };

export const CheckIcon = (p: Props) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="6.25" />
    <path d="M5.2 8.2l2 2 3.6-4" />
  </Icon>
);
export const SpinnerIcon = (p: Props) => (
  <Icon {...p} className={`icon-spin ${p.className ?? ""}`}>
    <path d="M8 1.75a6.25 6.25 0 1 0 6.25 6.25" />
  </Icon>
);
export const LockIcon = (p: Props) => (
  <Icon {...p}>
    <rect x="3.25" y="7" width="9.5" height="6.5" rx="1.5" />
    <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
  </Icon>
);
export const PlugIcon = (p: Props) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="6.25" />
    <path d="M4 4l8 8" />
  </Icon>
);
export const ClockIcon = (p: Props) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="6.25" />
    <path d="M8 4.5V8l2.2 1.4" />
  </Icon>
);
export const AlertIcon = (p: Props) => (
  <Icon {...p}>
    <path d="M8 1.9l6.3 11H1.7z" />
    <path d="M8 6.4v3.2M8 11.6v.1" />
  </Icon>
);
export const ErrorIcon = (p: Props) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="6.25" />
    <path d="M8 4.6v4M8 11v.1" />
  </Icon>
);
export const InfoIcon = (p: Props) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="6.25" />
    <path d="M8 7.2V11M8 5v.1" />
  </Icon>
);
export const PenIcon = (p: Props) => (
  <Icon {...p}>
    <path d="M10.4 2.6l3 3L5.6 13.4 2.2 13.8l.4-3.4z" />
    <path d="M9 4l3 3" />
  </Icon>
);
export const EyeIcon = (p: Props) => (
  <Icon {...p}>
    <path d="M1.5 8s2.3-4.5 6.5-4.5S14.5 8 14.5 8 12.2 12.5 8 12.5 1.5 8 1.5 8z" />
    <circle cx="8" cy="8" r="2" />
  </Icon>
);
export const ListIcon = (p: Props) => (
  <Icon {...p}>
    <path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4v.01M2.5 8v.01M2.5 12v.01" />
  </Icon>
);
export const DotsIcon = (p: Props) => (
  <Icon {...p}>
    <circle cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none" />
    <circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
    <circle cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none" />
  </Icon>
);
export const CloseIcon = (p: Props) => (
  <Icon {...p}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Icon>
);
