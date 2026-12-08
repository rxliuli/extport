import { useSyncExternalStore } from 'react'
import type { ActivationClient, Plan } from './index'
import type { ReviewPromptController, ReviewPromptMeta } from './review'

/**
 * Subscribe to the current plan. Returns `free` until the initial load
 * completes, then updates automatically as this context — or another context
 * via transport — activates or revokes.
 */
export function usePlan<TTier extends string, TLimit>(client: ActivationClient<TTier, TLimit>): Plan<TTier, TLimit> {
  return useSyncExternalStore(
    (onStoreChange) => client.subscribe(onStoreChange),
    () => client.getSnapshot(),
    () => client.getSnapshot(),
  )
}

/**
 * Subscribe to the review-prompt state. Returns hidden until loaded, then
 * updates immediately when `recordAction()` crosses the threshold (in this
 * context or from background via `browser.storage.onChanged`) or when the user
 * rates, snoozes, or dismisses the prompt.
 */
export function useReviewPrompt(controller: ReviewPromptController): ReviewPromptMeta {
  return useSyncExternalStore(
    (onStoreChange) => controller.subscribe(onStoreChange),
    () => controller.getSnapshot(),
    () => controller.getSnapshot(),
  )
}
