import { expect, test } from '@playwright/test'
import { Queries } from '../../src/shared/protocol/queries'

test.use({
  baseURL: 'http://127.0.0.1:4190',
  isMobile: true,
  hasTouch: true,
  viewport: { width: 390, height: 844 },
})

test('the packaged Web entry uses the phone width and dismisses navigation after routing', async ({
  page,
}) => {
  await page.routeWebSocket('**/rpc/events', () => {})
  await page.route('**/rpc/**', (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname)
    if (path === '/rpc/auth/status')
      return route.fulfill({
        json: {
          mode: 'fnosGateway',
          authed: true,
          canLogout: false,
          clientPairing: { cli: true, extension: false },
        },
      })
    if (path === '/rpc/auth/event-ticket')
      return route.fulfill({ json: { ticket: 'x'.repeat(32) } })
    if (path.endsWith(Queries.GetSettings))
      return route.fulfill({ json: { app: { language: 'en-US' } } })
    if (path.endsWith(Queries.GetUnreadNotificationCount))
      return route.fulfill({ json: 0 })
    return route.fulfill({ json: [] })
  })
  await page.goto('/#/notifications')
  await expect(page.locator('meta[name="motrix-integration"]')).toHaveAttribute(
    'content',
    'fnos'
  )
  await expect(page.locator('meta[name="viewport"]')).toHaveCount(1)
  expect(await page.evaluate(() => window.innerWidth)).toBe(390)
  const toggle = page.getByRole('button', { name: 'Toggle sidebar' })
  const settings = page.getByRole('link', { name: 'Settings' })
  await expect(toggle).toBeVisible()
  await expect(settings).toBeHidden()
  await toggle.tap()
  await settings.tap()
  await expect(page).toHaveURL(/#\/settings$/)
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible()
  await page.getByRole('button', { name: 'New task' }).tap()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeInViewport({ ratio: 1 })
  await dialog.getByRole('button', { name: 'Cancel' }).tap()
  await expect(dialog).toBeHidden()
  await toggle.tap()
  await page.getByRole('link', { name: 'Notifications' }).tap()
  await expect(page).toHaveURL(/#\/notifications$/)
  await expect(page.getByRole('dialog')).toBeHidden()

  await page.setViewportSize({ width: 1024, height: 768 })
  await expect(settings).toBeVisible()
  await settings.tap()
  await expect(page).toHaveURL(/#\/settings$/)
  await expect(settings).toBeVisible()
})
