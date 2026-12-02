import { readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

function nsisFileName(value) {
  if (/["\r\n]/.test(value)) {
    throw new Error(`Invalid NSIS path component: ${JSON.stringify(value)}`)
  }
  return value.replaceAll('$', () => '$$')
}

async function appendOwnedPaths(lines, directory, installPath) {
  lines.push(
    `  System::Call 'kernel32::GetFileAttributesW(w "${installPath}") i .r0'`,
    `  \${If} $0 != -1`,
    '    IntOp $0 $0 & 0x400',
    `    \${If} $0 == 0`
  )
  const entries = await readdir(directory, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  for (const entry of entries) {
    const installedEntry = `${installPath}\\${nsisFileName(entry.name)}`
    if (entry.isDirectory()) {
      await appendOwnedPaths(
        lines,
        path.join(directory, entry.name),
        installedEntry
      )
    } else if (entry.isFile()) {
      lines.push(`    Delete "${installedEntry}"`)
    } else {
      throw new Error(`Unexpected Windows package entry: ${installedEntry}`)
    }
  }
  if (installPath === '$INSTDIR\\resources') {
    // These files are added by the installer and are absent from the ZIP.
    lines.push(
      `    Delete "${installPath}\\elevate.exe"`,
      `    Delete "${installPath}\\torrent.ico"`
    )
  }
  if (installPath === '$INSTDIR') {
    lines.push(`    Delete "$INSTDIR\\\${UNINSTALL_FILENAME}"`)
  }
  lines.push(`    RMDir "${installPath}"`, `    \${EndIf}`, `  \${EndIf}`)
}

export default async function prepareWindowsUninstall(context) {
  if (context.electronPlatformName !== 'win32') return
  const target = context.targets.find((candidate) => candidate.name === 'nsis')
  if (!target) return

  const installerInclude = path.resolve(
    context.packager.projectDir,
    target.options.include ?? 'build/installer.nsh'
  )
  const generatedInclude = path.join(
    path.dirname(context.appOutDir),
    `mydownloader-uninstall-${context.arch}.nsh`
  )
  const lines = [
    `!include "${nsisFileName(installerInclude)}"`,
    '!macro customRemoveFiles',
    '  SetOutPath $TEMP',
    '  Push $0',
  ]
  // The stock uninstaller recursively removes the chosen installation directory.
  // Embed an immutable list of packaged paths and leave other files in place.
  await appendOwnedPaths(lines, context.appOutDir, '$INSTDIR')
  lines.push('  Pop $0', '!macroend', '')
  await writeFile(generatedInclude, lines.join('\n'))
  target.options = { ...target.options, include: generatedInclude }
}
