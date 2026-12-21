import { execFile } from 'node:child_process'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { auditServerRuntime } from './audit-server-runtime.mjs'
import { sha256 } from './lib/cli-and-fs.mjs'
import {
  betterSqlite3PackageFilter,
  copyPath,
  inventoryTree,
  parseStageArguments,
  readJson,
  replaceStageAtomically,
  resolveDependencyGraph,
  resolveStageRoot,
  validateStagedNativeModules,
} from './lib/stage-runtime.mjs'
import {
  betterSqlite3PrebuildName,
  normalizeRelativePath,
  parseServerTarget,
  resolveServerInput,
  stringifySortedJson,
  validateServerRuntimeContract,
  validateServerSizeBudgets,
} from './server-package-utils.mjs'
import { mdxpRuntimeFilter, pruneBuildOnly } from './staged-package-pruning.mjs'

const execFileAsync = promisify(execFile)
const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
)
const GENERATED_MANIFEST_FIELDS = [
  'author',
  'description',
  'homepage',
  'license',
  'productName',
  'version',
]

function generatedManifest(rootManifest, contract) {
  const manifest = {
    name: '@motrix/server-runtime',
  }
  for (const field of GENERATED_MANIFEST_FIELDS) {
    if (rootManifest[field] !== undefined) manifest[field] = rootManifest[field]
  }
  manifest.private = true
  manifest.type = 'module'
  manifest.main = 'dist/server/index.mjs'
  manifest.engines = { node: '>=24' }
  manifest.dependencies = Object.fromEntries(
    contract.runtimeRoots.map((name) => {
      const version = rootManifest.dependencies?.[name]
      if (typeof version !== 'string') {
        throw new Error(`runtime root ${name} is not in root dependencies`)
      }
      return [name, version]
    })
  )
  return manifest
}

function packageCopyFilter(name, target) {
  if (name === '@motrix/mdxp') return mdxpRuntimeFilter()
  if (name !== 'better-sqlite3') return pruneBuildOnly()
  return betterSqlite3PackageFilter(betterSqlite3PrebuildName(target))
}

async function fingerprintInput(repoRoot, input) {
  const source = path.join(repoRoot, input.source)
  const records = []
  async function addFile(filePath, relativePath) {
    const bytes = await readFile(filePath)
    records.push({
      path: relativePath,
      bytes: bytes.length,
      sha256: sha256(bytes),
    })
  }
  if (input.type === 'file') {
    await addFile(source, input.source)
  } else {
    async function walk(directory, relativeDirectory) {
      const entries = await readdir(directory, { withFileTypes: true })
      entries.sort((left, right) => left.name.localeCompare(right.name))
      for (const entry of entries) {
        const entryPath = path.join(directory, entry.name)
        const relativePath = path.posix.join(relativeDirectory, entry.name)
        if (entry.isDirectory()) await walk(entryPath, relativePath)
        else if (entry.isFile()) await addFile(entryPath, relativePath)
        else
          throw new Error(`fingerprint input contains a symlink: ${entryPath}`)
      }
    }
    await walk(source, input.source)
  }
  return {
    source: input.source,
    destination: input.destination,
    files: records,
  }
}

export async function assertServerExternalsResolve(stageRoot, specifiers) {
  const script = [
    `const specifiers = ${JSON.stringify(specifiers)}`,
    'for (const specifier of specifiers) {',
    '  try { import.meta.resolve(specifier) }',
    '  catch (error) {',
    '    console.error(specifier + ": " + error.message)',
    '    process.exitCode = 1',
    '  }',
    '}',
  ].join('\n')
  try {
    await execFileAsync(
      process.execPath,
      ['--input-type=module', '--eval', script],
      {
        cwd: stageRoot,
        encoding: 'utf8',
      }
    )
  } catch (error) {
    throw new Error(
      `staged Server cannot resolve built externals: ${error.stderr?.trim() ?? error.message}`,
      { cause: error }
    )
  }
}

export async function stageServerApp(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? REPOSITORY_ROOT)
  const canonicalRepoRoot = await realpath(repoRoot)
  const target = parseServerTarget({
    platform: options.platform,
    arch: options.arch,
    libc: options.libc,
    strict: options.strict,
    ci: options.ci,
  })
  const contract = validateServerRuntimeContract(
    options.contract ??
      (await readJson(
        path.join(repoRoot, 'scripts/server-runtime-dependencies.json'),
        'server runtime contract'
      ))
  )
  const budgets = validateServerSizeBudgets(
    options.budgets ??
      (await readJson(
        path.join(repoRoot, 'scripts/server-package-size-budgets.json'),
        'server size budgets'
      ))
  )
  if (!contract.supportedTargets.includes(target.key)) {
    throw new Error(`unsupported Server package target ${target.key}`)
  }
  const resolvedContract = {
    ...contract,
    buildInputs: contract.buildInputs
      .map((input) => resolveServerInput(input, target))
      .sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0)),
    resourceInputs: contract.resourceInputs
      .map((input) => resolveServerInput(input, target))
      .sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0)),
  }
  const inputs = [
    ...resolvedContract.buildInputs,
    ...resolvedContract.resourceInputs,
  ]
  const inputDestinations = inputs.map((input) => input.destination)
  if (new Set(inputDestinations).size !== inputDestinations.length) {
    throw new Error(
      `Server runtime contract has duplicate destinations for ${target.key}`
    )
  }

  const stageRoot = resolveStageRoot(
    repoRoot,
    canonicalRepoRoot,
    options.outputDir,
    'dist/server-app'
  )
  await mkdir(path.dirname(stageRoot), { recursive: true })

  const audit = await auditServerRuntime({
    repoRoot,
    contract: resolvedContract,
    budgets,
  })
  const rootManifest = await readJson(
    path.join(repoRoot, 'package.json'),
    'root package manifest'
  )
  const appManifest = generatedManifest(rootManifest, contract)
  const inputFingerprints = []
  for (const input of inputs) {
    inputFingerprints.push(await fingerprintInput(repoRoot, input))
  }

  const temporaryRoot = await mkdtemp(
    path.join(path.dirname(stageRoot), `.${path.basename(stageRoot)}-`)
  )
  try {
    for (const input of inputs) {
      await copyPath(
        path.join(repoRoot, input.source),
        path.join(temporaryRoot, input.destination),
        canonicalRepoRoot
      )
    }
    await writeFile(
      path.join(temporaryRoot, 'package.json'),
      stringifySortedJson(appManifest),
      { mode: 0o644 }
    )

    const { sortedPlacements, packageRecords, optionalOmissions } =
      await resolveDependencyGraph({
        repoRoot,
        canonicalRepoRoot,
        rootManifest,
        target,
        requiredRoots: contract.runtimeRoots,
        normalizeRelativePath,
      })

    for (const placement of sortedPlacements) {
      const destination = path.join(temporaryRoot, placement.destination)
      await copyPath(placement.sourceRoot, destination, canonicalRepoRoot, {
        filter: packageCopyFilter(placement.manifest.name, target),
        skipNodeModules: true,
      })
      await validateStagedNativeModules(
        destination,
        target,
        placement.manifest.name,
        betterSqlite3PrebuildName(target)
      )
    }

    await assertServerExternalsResolve(
      temporaryRoot,
      audit.externals.specifiers
    )
    const inventory = await inventoryTree(temporaryRoot, {
      rejectSymlinks: true,
    })
    const stageManifest = {
      schemaVersion: 1,
      target,
      rootVersion: rootManifest.version,
      externals: audit.externals,
      inputFingerprints,
      packages: packageRecords,
      optionalOmissions,
      inventory,
    }
    await writeFile(
      path.join(temporaryRoot, '.motrix-server-stage.json'),
      stringifySortedJson(stageManifest),
      { mode: 0o644 }
    )
    await replaceStageAtomically(stageRoot, temporaryRoot)
    return { manifest: stageManifest, stageRoot }
  } catch (error) {
    await rm(temporaryRoot, { recursive: true }).catch(() => undefined)
    throw error
  }
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseStageArguments(argv, ['--arch', '--libc', '--platform'])
  const result = await stageServerApp({
    platform: args.get('--platform'),
    arch: args.get('--arch'),
    libc: args.get('--libc'),
    strict: args.has('--strict') || Boolean(process.env.CI),
  })
  console.log(
    `Staged ${result.manifest.target.key} Server app at ${result.stageRoot}`
  )
  return result
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
