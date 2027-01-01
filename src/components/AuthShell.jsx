import { useEffect, useState } from 'react'
import { useForcedTheme } from '../contexts/ThemeContext'
import Logo from './Logo'

/** The room moves only for those who have not asked for less motion or data. */
const still = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches || !!navigator.connection?.saveData

/**
 * The frame of the pages before the login: the evening room of the school's
 * site across the whole window, the form on its dark side. Always dark,
 * whatever the theme of the app. On phones the room is above the form.
 */
export default function AuthShell({ children }) {
  useForcedTheme('dark')
  const [moving] = useState(() => !still())
  const [playing, setPlaying] = useState(false)
  useEffect(() => { new Image().src = '/auth/room.jpg' }, [])
  return (
    <div className="relative min-h-[100dvh] bg-[#0a090d] text-[#f3eee6] isolate">
      <div className="auth-room fixed inset-x-0 top-0 -z-10 h-[46dvh] lg:h-full overflow-hidden" aria-hidden="true">
        <img src="/auth/room.jpg" alt="" className="absolute inset-0 w-full h-full object-cover object-[78%_50%]" />
        {moving && (
          <video src="/auth/room.mp4" muted loop autoPlay playsInline preload="auto" onPlaying={() => setPlaying(true)}
            className={`absolute inset-0 w-full h-full object-cover object-[78%_50%] transition-opacity !duration-1000 ${playing ? 'opacity-100' : 'opacity-0'}`} />
        )}
      </div>
      <div className="min-h-[100dvh] flex flex-col px-5 pb-10 pt-[calc(env(safe-area-inset-top)+1.25rem)] lg:px-[6vw] lg:py-10">
        <Logo size="lg" variant="light" className="!justify-start max-lg:[&_img]:w-28" />
        <main className="w-full max-w-[25rem] max-sm:mx-auto mt-[27dvh] lg:my-auto lg:py-12">{children}</main>
      </div>
    </div>
  )
}
