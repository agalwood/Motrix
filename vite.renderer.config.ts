import {
  type ExecFileSyncOptionsWithStringEncoding,
  execFileSync,
} from 'node:child_process'
import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'
import packageJson from './package.json' with { type: 'json' }
import { appLocaleProjection } from './scripts/vite-app-locales'
import { PRODUCTION_OUTPUT } from './scripts/vite-production-output'

function getGitCommit(): string | null {
  const options: ExecFileSyncOptionsWithStringEncoding = {
    cwd: import.meta.dirname,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
  }
  try {
    if (execFileSync('git', ['status', '--porcelain'], options).trim()) {
      return null
    }
    return execFileSync(
      'git',
      ['rev-parse', '--verify', 'HEAD'],
      options
    ).trim()
  } catch {
    return null
  }
}

export default defineConfig(({ command }) => ({
  // Electron file:// + asar needs relative asset paths; the default
  // '/' resolves to the filesystem root, not inside the asar.
  base: './',
  plugins: [
    tailwindcss(),
    appLocaleProjection(
      path.resolve(import.meta.dirname, 'src/shared/locales'),
      'renderer'
    ),
  ],
  worker: { rollupOptions: { output: PRODUCTION_OUTPUT } },
  define: {
    __MOTRIX_TARGET__: JSON.stringify('electron'),
    __MOTRIX_FNOS__: JSON.stringify(false),
    __MOTRIX_PREVIEW_MAC_MENU__: JSON.stringify(
      command === 'serve' && process.env.MOTRIX_PREVIEW_MAC_MENU === '1'
    ),
    __MOTRIX_APP_METADATA__: JSON.stringify({
      name: packageJson.productName,
      version: packageJson.version,
      author: packageJson.author,
      license: packageJson.license,
      ...(command === 'build' && {
        build: { time: new Date().toISOString(), commit: getGitCommit() },
      }),
    }),
  },
  build: {
    cssMinify: 'lightningcss',
    rollupOptions: { output: PRODUCTION_OUTPUT },
    outDir: 'dist/renderer',
    emptyOutDir: true,
    minify: 'oxc',
    sourcemap: false,
  },
  resolve: {
    alias: {
      '@shared': path.resolve(import.meta.dirname, 'src/shared'),
      '@renderer': path.resolve(import.meta.dirname, 'src/renderer'),
      path: path.resolve(
        import.meta.dirname,
        'src/renderer/lib/path-browser-shim.ts'
      ),
    },
  },
}))
