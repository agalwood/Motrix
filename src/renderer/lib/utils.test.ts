import { describe, expect, it } from 'vitest'
import { cn } from './utils'

describe('cn', () => {
  it('preserves explicit line height when font size has no slash modifier', () => {
    expect(cn('leading-8', 'text-lg')).toBe('leading-8 text-lg')
    expect(cn('text-lg', 'leading-8')).toBe('text-lg leading-8')
  })

  it('allows a font-size line-height modifier to override earlier leading', () => {
    expect(cn('leading-8', 'text-lg/7')).toBe('text-lg/7')
  })

  it('merges conditional and conflicting classes', () => {
    expect(cn('p-2', false, { 'p-4': true }, ['text-sm', 'text-lg'])).toBe(
      'p-4 text-lg'
    )
  })
})
