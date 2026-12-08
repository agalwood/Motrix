import { z } from 'zod'

export const onboardingStateSchema = z
  .object({
    disclaimerAccepted: z.boolean().catch(false),
  })
  .catch({ disclaimerAccepted: false })

export type OnboardingState = z.infer<typeof onboardingStateSchema>

export const DEFAULT_ONBOARDING_STATE: OnboardingState =
  onboardingStateSchema.parse({})
