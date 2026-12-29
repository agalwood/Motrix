import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { builtinModules, createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  normalizeRelativePath,
  packageNameFromSpecifier,
  parseTarget,
  stringifySortedJson,
  validateRuntimeDependencyContract,
} from './electron-package-utils.mjs'
import { sha256 } from './lib/cli-and-fs.mjs'
import {
  betterSqlite3PackageFilter,
  copyTree,
  inventoryTree,
  parseStageArguments,
  readJson,
  replaceStageAtomically,
  resolveDependencyGraph,
  resolveStageRoot,
  validateStagedNativeModules,
} from './lib/stage-runtime.mjs'
import { mdxpRuntimeFilter, pruneBuildOnly } from './staged-package-pruning.mjs'

const BUILD_OUTPUTS = [
  { directory: 'dist/core/plugin/host', entry: 'quick-js-worker.cjs' },
  { directory: 'dist/main', entry: 'index.cjs' },
  { directory: 'dist/main', entry: 'media-quickjs.cjs' },
  { directory: 'dist/preload', entry: 'preload.cjs' },
  { directory: 'dist/renderer', entry: 'index.html' },
]
const BUILD_DIRECTORIES = new Set(
  BUILD_OUTPUTS.map((output) => output.directory)
)
const BUILTIN_MODULES = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
  'electron',
])
const GENERATED_MANIFEST_FIELDS = [
  'name',
  'productName',
  'version',
  'description',
  'homepage',
  'author',
  'license',
  'type',
  'main',
  'private',
]

async function assertBuildOutputs(repoRoot) {
  for (const output of BUILD_OUTPUTS) {
    const entry = path.join(repoRoot, output.directory, output.entry)
    const info = await stat(entry).catch(() => null)
    if (!info?.isFile()) {
      throw new Error(`missing Electron build output: ${entry}`)
    }
  }
}

async function fingerprintBuildOutputs(repoRoot) {
  const fingerprints = []
  for (const output of BUILD_OUTPUTS) {
    const relativePath = path.posix.join(output.directory, output.entry)
    const bytes = await readFile(path.join(repoRoot, relativePath))
    fingerprints.push({
      path: relativePath,
      bytes: bytes.length,
      sha256: sha256(bytes),
    })
  }
  return fingerprints.sort((left, right) => left.path.localeCompare(right.path))
}

function targetList(contract, target) {
  const platform = contract.platforms[target.platform]
  return {
    required: [...contract.common, ...platform.required],
    optional: [...platform.optional],
  }
}

function generatedManifest(rootManifest, contract, target) {
  const manifest = {}
  for (const field of GENERATED_MANIFEST_FIELDS) {
    if (rootManifest[field] !== undefined) manifest[field] = rootManifest[field]
  }

  const roots = targetList(contract, target)
  manifest.dependencies = Object.fromEntries(
    roots.required.map((name) => {
      const version = rootManifest.dependencies?.[name]
      if (typeof version !== 'string') {
        throw new Error(`required runtime root ${name} is not in dependencies`)
      }
      return [name, version]
    })
  )
  if (roots.optional.length > 0) {
    manifest.optionalDependencies = Object.fromEntries(
      roots.optional.map((name) => {
        const version = rootManifest.optionalDependencies?.[name]
        if (typeof version !== 'string') {
          throw new Error(
            `optional runtime root ${name} is not in optionalDependencies`
          )
        }
        return [name, version]
      })
    )
  }
  return manifest
}

function packageCopyFilter(name, target) {
  if (name === '@motrix/mdxp') return mdxpRuntimeFilter()
  if (name === 'better-sqlite3') {
    return betterSqlite3PackageFilter(`${target.key}.node`)
  }
  if (name === '@resvg/resvg-wasm') {
    return pruneBuildOnly(
      (relative) => relative.replaceAll(path.sep, '/') !== 'index_bg.wasm'
    )
  }
  if (name === 'electron-liquid-glass') {
    return pruneBuildOnly((relative) => {
      const portable = relative.replaceAll(path.sep, '/')
      if (portable === 'prebuilds' || !portable.startsWith('prebuilds/')) {
        return true
      }
      return (
        portable === `prebuilds/${target.key}` ||
        portable.startsWith(`prebuilds/${target.key}/`)
      )
    })
  }
  return pruneBuildOnly()
}

function readStaticString(source, start) {
  const quote = source[start]
  let value = ''
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index]
    if (character === quote) return { value, end: index + 1 }
    if (character === '\\') {
      index += 1
      if (index >= source.length) return undefined
      value += source[index]
    } else {
      value += character
    }
  }
  return undefined
}

export function scanStaticExternals(source) {
  const specifiers = new Set()
  let index = 0
  while (index < source.length) {
    const character = source[index]
    const next = source[index + 1]
    if (character === '/' && next === '/') {
      index = source.indexOf('\n', index + 2)
      if (index === -1) break
      continue
    }
    if (character === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end === -1 ? source.length : end + 2
      continue
    }
    if (character === '"' || character === "'" || character === '`') {
      const literal = readStaticString(source, index)
      index = literal?.end ?? source.length
      continue
    }

    const identifier = source.startsWith('require', index)
      ? 'require'
      : source.startsWith('import', index)
        ? 'import'
        : undefined
    if (!identifier) {
      index += 1
      continue
    }
    const before = source[index - 1]
    const after = source[index + identifier.length]
    if (/[\w$]/.test(before ?? '') || /[\w$]/.test(after ?? '')) {
      index += identifier.length
      continue
    }
    let cursor = index + identifier.length
    while (/\s/.test(source[cursor] ?? '')) cursor += 1
    if (source[cursor] !== '(') {
      index += identifier.length
      continue
    }
    cursor += 1
    while (/\s/.test(source[cursor] ?? '')) cursor += 1
    const quote = source[cursor]
    if (quote !== '"' && quote !== "'") {
      index = cursor
      continue
    }
    const literal = readStaticString(source, cursor)
    if (!literal) break
    cursor = literal.end
    while (/\s/.test(source[cursor] ?? '')) cursor += 1
    if (source[cursor] === ')') {
      const specifier = literal.value
      if (
        !specifier.startsWith('.') &&
        !specifier.startsWith('/') &&
        !BUILTIN_MODULES.has(specifier)
      ) {
        specifiers.add(specifier)
      }
    }
    index = cursor
  }
  return [...specifiers].sort()
}

async function collectJavaScriptFiles(directory) {
  const files = []
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(entryPath)
      else if (/\.(?:cjs|js|mjs)$/.test(entry.name)) files.push(entryPath)
    }
  }
  await walk(directory)
  return files.sort()
}

async function validateStaticExternals(stageRoot) {
  const specifiers = new Set()
  for (const directory of BUILD_DIRECTORIES) {
    if (directory === 'dist/renderer') continue
    const files = await collectJavaScriptFiles(path.join(stageRoot, directory))
    for (const file of files) {
      const source = await readFile(file, 'utf8')
      for (const specifier of scanStaticExternals(source)) {
        specifiers.add(specifier)
      }
    }
  }

  const stageRequire = createRequire(path.join(stageRoot, 'package.json'))
  for (const specifier of [...specifiers].sort()) {
    const packageName = packageNameFromSpecifier(specifier)
    try {
      stageRequire.resolve(specifier)
    } catch (error) {
      throw new Error(
        `staged Electron app cannot resolve external ${specifier} (${packageName})`,
        { cause: error }
      )
    }
  }
  return [...specifiers].sort()
}

export async function stageElectronApp(options = {}) {
  const repoRoot = path.resolve(
    options.repoRoot ?? fileURLToPath(new URL('..', import.meta.url))
  )
  const canonicalRepoRoot = await realpath(repoRoot)
  const target = parseTarget({
    platform: options.platform,
    arch: options.arch,
    strict: options.strict,
    ci: options.ci,
  })
  const contract = validateRuntimeDependencyContract(
    options.contract ??
      (await readJson(
        path.join(repoRoot, 'scripts/electron-runtime-dependencies.json'),
        'runtime dependency contract'
      ))
  )
  if (!contract.supportedTargets.includes(target.key)) {
    throw new Error(`unsupported Electron package target ${target.key}`)
  }

  const stageRoot = resolveStageRoot(
    repoRoot,
    canonicalRepoRoot,
    options.outputDir,
    'dist/electron-app',
    true
  )
  await assertBuildOutputs(repoRoot)
  const buildOutputs = await fingerprintBuildOutputs(repoRoot)

  const rootManifest = await readJson(
    path.join(repoRoot, 'package.json'),
    'root package manifest'
  )
  const appManifest = generatedManifest(rootManifest, contract, target)
  const temporaryRoot = await mkdtemp(
    path.join(path.dirname(stageRoot), `.${path.basename(stageRoot)}-`)
  )

  try {
    for (const directory of BUILD_DIRECTORIES) {
      await copyTree(
        path.join(repoRoot, directory),
        path.join(temporaryRoot, directory),
        canonicalRepoRoot
      )
    }
    await writeFile(
      path.join(temporaryRoot, 'package.json'),
      stringifySortedJson(appManifest)
    )

    const roots = targetList(contract, target)
    const { placements, sortedPlacements, packageRecords, optionalOmissions } =
      await resolveDependencyGraph({
        repoRoot,
        canonicalRepoRoot,
        rootManifest,
        target,
        requiredRoots: roots.required,
        optionalRoots: roots.optional,
        normalizeRelativePath,
      })

    for (const placement of sortedPlacements) {
      const destination = path.join(temporaryRoot, placement.destination)
      await copyTree(placement.sourceRoot, destination, canonicalRepoRoot, {
        filter: packageCopyFilter(placement.manifest.name, target),
        skipNodeModules: true,
      })
      await validateStagedNativeModules(
        destination,
        target,
        placement.manifest.name
      )
    }

    const externals = await validateStaticExternals(temporaryRoot)
    const inventory = await inventoryTree(temporaryRoot)
    const resvgPlacement = [...placements.values()].find(
      (placement) => placement.manifest.name === '@resvg/resvg-wasm'
    )
    let resvgWasmSha256
    if (resvgPlacement) {
      const resourcePath = path.join(repoRoot, 'extra/tray/resvg.wasm')
      const resource = await readFile(resourcePath).catch((error) => {
        throw new Error(`missing macOS resvg resource: ${resourcePath}`, {
          cause: error,
        })
      })
      resvgWasmSha256 = sha256(resource)
    }
    const stageManifest = {
      schemaVersion: 1,
      target,
      rootVersion: rootManifest.version,
      buildOutputs,
      externals,
      packages: packageRecords,
      optionalOmissions,
      inventory,
      ...(resvgWasmSha256 ? { resvgWasmSha256 } : {}),
    }
    await writeFile(
      path.join(temporaryRoot, '.motrix-package-stage.json'),
      stringifySortedJson(stageManifest)
    )
    await replaceStageAtomically(stageRoot, temporaryRoot)
    return { manifest: stageManifest, stageRoot }
  } catch (error) {
    await rm(temporaryRoot, { recursive: true }).catch(() => undefined)
    throw error
  }
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseStageArguments(argv, ['--platform', '--arch'])
  const result = await stageElectronApp({
    platform: args.get('--platform'),
    arch: args.get('--arch'),
    strict: args.has('--strict') || Boolean(process.env.CI),
  })
  console.log(
    `Staged ${result.manifest.target.key} Electron app at ${result.stageRoot}`
  )
  return result
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main()
}
