/**
 * INTERNO Logo component
 * Renders the official INTERNO SVG branding
 *
 * Props:
 *   size: 'sm' | 'md' | 'lg' | 'xl' — controls overall scale
 *   variant: 'dark' | 'light' | 'color' — color scheme
 *   className: string — additional CSS classes
 */
export default function Logo({ size = 'md', variant = 'dark', className = '' }) {
  const sizes = {
    sm:  { width: 'w-20' },
    md:  { width: 'w-28' },
    lg:  { width: 'w-36' },
    xl:  { width: 'w-44' },
  }

  const s = sizes[size] || sizes.md

  // The source SVG is white. 'dark' inverts it to ink for light surfaces,
  // 'light' keeps it white, 'auto' follows the app theme (see index.css).
  const variantClass = {
    dark: '[filter:invert(1)]',
    light: '',
    auto: 'logo-auto',
  }[variant] ?? ''

  return (
    <div className={`flex items-center justify-center ${className}`}>
      <img
        src="/wordmark.svg"
        alt="INTERNO"
        className={`${s.width} h-auto object-contain ${variantClass}`}
      />
    </div>
  )
}
