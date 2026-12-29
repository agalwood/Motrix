import { createHashRouter, Navigate, type RouteObject } from 'react-router'
import { RootRouteFailure, RouteFailure } from './components/renderer-boundary'
import { AppLayout } from './layouts/app-layout'
import type { RouteHandle } from './router-types'
import { DashboardPage } from './routes/dashboard/dashboard-page'
import { DownloadsEntry } from './routes/downloads/downloads-entry'
import { DownloadsPage } from './routes/downloads/downloads-page'
import { MediaParsePage } from './routes/media/parse-page'
import { NotificationsPage } from './routes/notifications/notifications-page'
import { PluginDetailPage } from './routes/plugins/plugin-detail-page'
import { PluginDiagnosticsPage } from './routes/plugins/plugin-diagnostics-page'
import { PluginsPage } from './routes/plugins/plugins-page'
import { SettingsPage } from './routes/settings/settings-page'
import { TrackersPage } from './routes/trackers/trackers-page'

const routes = [
  {
    path: '/',
    errorElement: <RootRouteFailure />,
    element: <AppLayout />,
    children: [
      {
        index: true,
        element: <DashboardPage />,
        handle: { transparentInset: true } satisfies RouteHandle,
      },
      {
        path: 'downloads',
        children: [
          { index: true, element: <DownloadsEntry /> },
          { path: ':filter', element: <DownloadsPage /> },
        ],
      },
      {
        path: 'media',
        children: [
          { index: true, element: <Navigate to="parse" replace /> },
          { path: 'parse', element: <MediaParsePage /> },
        ],
      },
      { path: 'trackers', element: <TrackersPage /> },
      { path: 'plugins', element: <PluginsPage /> },
      {
        path: 'plugins/diagnostics',
        element: <PluginDiagnosticsPage />,
      },
      { path: 'plugins/:id', element: <PluginDetailPage /> },
      { path: 'notifications', element: <NotificationsPage /> },
      // MigrationPage is retained by AppLayout across navigation.
      { path: 'migration', element: null },
      {
        path: 'settings',
        element: <SettingsPage />,
        children: [{ path: ':cardId', element: null }],
      },
    ],
  },
] satisfies RouteObject[]

for (const route of routes[0].children)
  Object.assign(route, { errorElement: <RouteFailure /> })

export const router = createHashRouter(routes)
