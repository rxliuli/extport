import { defineRouteMiddleware } from '@astrojs/starlight/route-data'

const API_OVERVIEW_TITLE = 'REST API reference | extport'
const API_OVERVIEW_DESCRIPTION =
  'REST API reference for extport — manage browser extensions, store credentials, releases, licensing, subscriptions, and analytics programmatically.'

export const onRequest = defineRouteMiddleware((context) => {
  const { starlightRoute } = context.locals
  const pathname = context.url.pathname.replace(/\/+$/, '') || '/'

  if (pathname !== '/docs/api') return

  const head = starlightRoute.head
  for (const entry of head) {
    if (entry.tag === 'title') {
      entry.content = API_OVERVIEW_TITLE
    } else if (entry.tag === 'meta' && entry.attrs?.name === 'description') {
      entry.attrs.content = API_OVERVIEW_DESCRIPTION
    } else if (entry.tag === 'meta' && entry.attrs?.property === 'og:title') {
      entry.attrs.content = 'REST API reference'
    } else if (entry.tag === 'meta' && entry.attrs?.property === 'og:description') {
      entry.attrs.content = API_OVERVIEW_DESCRIPTION
    }
  }
})
