/** Codename: Kaiju's wordmark: condensed heavy Bricolage; the i's dot is a play triangle in the accent. */
export function Wordmark({ size = 30 }: { size?: number }) {
  return (
    <span
      aria-hidden
      className="font-display relative inline-flex items-baseline leading-none font-extrabold tracking-[-0.02em] whitespace-nowrap"
      style={{ fontSize: size, fontStretch: '75%' }}
    >
      Codename:<span className="ml-[0.2em]">Ka</span>
      <span className="relative">
        ı
        <svg
          viewBox="0 0 10 10"
          className="absolute left-1/2 -translate-x-1/2 fill-accent"
          style={{ width: size * 0.2, height: size * 0.2, top: size * 0.08, marginLeft: size * 0.13 }}
        >
          <path d="M1 0.6 L9.4 5 L1 9.4 Z" />
        </svg>
      </span>
      ju
    </span>
  );
}
