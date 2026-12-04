import { useId } from 'react'

/** Decorative OpsAgent mark: an agent "core" inside an orbit ring. */
function BrandMark({ size = 28 }: { size?: number }) {
  // Unique per instance so two marks on one page never share a gradient id.
  const gradientId = `brand-mark-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`
  return (
    <svg
      className="brand-mark"
      viewBox="0 0 32 32"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#22d3ee" />
          <stop offset="1" stopColor="#a78bfa" />
        </linearGradient>
      </defs>
      <circle cx="16" cy="16" r="13" fill="none" stroke={`url(#${gradientId})`} strokeWidth="2" />
      <circle cx="16" cy="16" r="6" fill={`url(#${gradientId})`} />
      <circle cx="27" cy="10" r="2.5" fill="#22d3ee" />
    </svg>
  )
}

export default BrandMark
