export const APP_NAME = 'MyDownloader'
export const APP_ID = 'app.mydownloader.desktop'
export const APP_PROTOCOL = 'mydownloader'
// Built-in plugins declare compatibility with the upstream Motrix host API.
export const PLUGIN_HOST_VERSION = '2.4.8'
export const DEFAULT_SAVE_DIR = 'Downloads'
export const ENGINE_RPC_PORT = 16900
export const ENGINE_RPC_SECRET = 'motrix-secret'

export enum RunMode {
  Standard = 1,
  TrayOnly = 2,
  HideTray = 3,
}
