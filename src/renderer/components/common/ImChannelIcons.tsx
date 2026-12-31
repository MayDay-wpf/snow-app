type LogoProps = {
  size?: number;
  className?: string;
};

export function FeishuLogo({
  size = 14,
  className,
}: LogoProps): React.JSX.Element {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path
        d="M10 8c0 1 7 3.5 14.745 16.744 0 0 4.184-4.363 6.255-5.744 1.5-1 2.712-1.332 2.712-1.332C33.712 15.156 29.5 8 28 8z"
        fill="#00d6b9"
      />
      <path
        d="M43.5 18.5c-1-.667-3.65-1.771-6.5-1.5a15 15 0 0 0-3.288.668S32.5 18 31 19c-2.07 1.38-6.255 5.744-6.255 5.744-1.428 1.397-3.05 2.732-5.245 3.756 0 0 7 3 11.5 3 5.063 0 7-3.5 7-3.5 1.5-3.305 3.5-7 5.5-9.5"
        fill="#163c9a"
      />
      <path
        d="M4 17.5v17c0 1 6 5.5 15 5.5 10 0 17.05-7.705 19-12 0 0-1.937 3.5-7 3.5-4.5 0-11.5-3-11.5-3-5.117-2.239-10.03-6.577-12.906-9.117C4.974 17.953 4 17.093 4 17.5"
        fill="#3370ff"
      />
    </svg>
  );
}

export function TelegramLogo({
  size = 14,
  className,
}: LogoProps): React.JSX.Element {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 240 240"
      xmlns="http://www.w3.org/2000/svg"
      role="presentation"
      aria-hidden="true"
    >
      <circle cx="120" cy="120" r="120" fill="#229ED9" />
      <path
        fill="#ffffff"
        d="M54.3 118.8c-7.4 2.9-7.3 7.2 0.6 9.7l28.4 8.9 10.9 33.4c1.3 3.6 2.5 5 5.2 5 2.7 0 3.9-1.2 5.5-2.8l13.4-13 27.9 20.6c5.1 2.8 8.8 1.4 10.1-4.7l18.3-86.4c1.9-7.7-2.9-11.2-8-8.9zm21 12.1 79.4-44.5c3.9-2.2 7.5-1 4.8 2.3l-68 61.4-2.7 27.6z"
      />
    </svg>
  );
}
