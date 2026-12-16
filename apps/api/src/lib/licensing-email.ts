// The fulfillment email — the only artifact a buyer receives for their
// purchase, so unlike operational notifications (lib/notify.ts, which
// swallows send failures) this one propagates errors: the webhook handler
// turns them into a 5xx so the failure is at least visible in the
// tenant's Stripe delivery log instead of silently losing the code.

import { isValidHttpUrl, type EntitlementType, type SubscriptionStatus } from '@extport/shared'

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

export interface LicenseEmail {
  to: string
  productName: string
  tier: string
  key: string
  maxActivations: number
  entitlementType?: EntitlementType
  subscriptionStatus?: SubscriptionStatus | null
  currentPeriodEnd?: string | null
  /** The selling tenant's help link (settings.supportUrl), if set. */
  supportUrl?: string | null
  /** The selling tenant's Stripe Customer Portal login link, if set. */
  billingPortalUrl?: string | null
}

/** Where buyers can look their codes up again and see their devices. */
const PORTAL_URL = 'https://portal.extport.dev/portal'

export async function sendMagicLinkEmail(env: Env, to: string, url: string): Promise<void> {
  const text = [
    `Click the link below to sign in to your purchases:`,
    '',
    url,
    '',
    `The link is valid for 15 minutes and can be used once. If you didn't`,
    `request it, you can safely ignore this email.`,
  ].join('\n')
  const html = [
    `<p>Click the link below to sign in to your purchases:</p>`,
    `<p><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`,
    `<p>The link is valid for 15 minutes and can be used once. If you didn't request it, you can safely ignore this email.</p>`,
  ].join('\n')
  await env.EMAIL.send({
    to,
    from: { email: env.NOTIFICATION_FROM_EMAIL, name: 'extport' },
    subject: 'Sign in to your purchases',
    text,
    html,
  })
}

export async function sendLicenseEmail(env: Env, email: LicenseEmail): Promise<void> {
  const isRecurring = email.entitlementType === 'recurring'
  const billingPortalUrl =
    email.billingPortalUrl && isValidHttpUrl(email.billingPortalUrl) ? email.billingPortalUrl : null
  const periodDate = email.currentPeriodEnd ? email.currentPeriodEnd.slice(0, 10) : null
  const periodLine =
    isRecurring && periodDate
      ? email.subscriptionStatus === 'trialing'
        ? `Your trial ends on ${periodDate}.`
        : `Your current billing period runs through ${periodDate}.`
      : null

  const deviceWord = email.maxActivations === 1 ? 'device' : 'devices'
  const text = [
    isRecurring
      ? `Thanks for subscribing to ${email.productName} (${email.tier})!`
      : `Thanks for purchasing ${email.productName} (${email.tier})!`,
    '',
    `Your activation code:`,
    '',
    `    ${email.key}`,
    '',
    `Open the extension's settings and enter this code to activate. The`,
    `license covers up to ${email.maxActivations} ${deviceWord}.`,
    ...(periodLine ? ['', periodLine] : []),
    '',
    `Keep this email — the code is your proof of purchase. You can also find`,
    `all your codes at ${PORTAL_URL}`,
    ...(isRecurring && billingPortalUrl ? ['', `Manage your subscription: ${billingPortalUrl}`] : []),
    ...(email.supportUrl ? ['', `Need help? ${email.supportUrl.replace(/^mailto:/i, '')}`] : []),
  ].join('\n')
  const html = [
    isRecurring
      ? `<p>Thanks for subscribing to <strong>${escapeHtml(email.productName)}</strong> (${escapeHtml(email.tier)})!</p>`
      : `<p>Thanks for purchasing <strong>${escapeHtml(email.productName)}</strong> (${escapeHtml(email.tier)})!</p>`,
    `<p>Your activation code:</p>`,
    `<p style="font:20px/1.6 ui-monospace,monospace;letter-spacing:1px"><strong>${escapeHtml(email.key)}</strong></p>`,
    `<p>Open the extension's settings and enter this code to activate. The license covers up to ${email.maxActivations} ${deviceWord}.</p>`,
    ...(periodLine ? [`<p>${escapeHtml(periodLine)}</p>`] : []),
    `<p>Keep this email — the code is your proof of purchase. You can also find all your codes at <a href="${PORTAL_URL}">${PORTAL_URL.replace('https://', '')}</a>.</p>`,
    ...(isRecurring && billingPortalUrl
      ? [
          `<p>Manage or cancel your subscription anytime in the <a href="${escapeHtml(billingPortalUrl).replaceAll('"', '&quot;')}">billing portal</a>.</p>`,
        ]
      : []),
    ...(email.supportUrl
      ? [
          `<p>Need help? <a href="${escapeHtml(email.supportUrl).replaceAll('"', '&quot;')}">${escapeHtml(email.supportUrl.replace(/^mailto:/i, ''))}</a></p>`,
        ]
      : []),
  ].join('\n')
  await env.EMAIL.send({
    to: email.to,
    from: { email: env.NOTIFICATION_FROM_EMAIL, name: email.productName },
    subject: isRecurring ? `Your ${email.productName} subscription` : `Your ${email.productName} activation code`,
    text,
    html,
  })
}
