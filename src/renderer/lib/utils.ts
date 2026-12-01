import type { ClassValue } from 'clsx'
import { clsx } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

// Tailwind 4 keeps an explicit leading utility when font size has no modifier.
const twMerge = extendTailwindMerge({
  override: { conflictingClassGroups: { 'font-size': [] } },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
