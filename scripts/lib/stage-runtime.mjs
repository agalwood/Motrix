import {
  chmod,
  cp,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { assertNativeBinaryTarget } from '../native-binary-target.mjs'
import { pruneBuildOnly } from '../staged-package-pruning.mjs'
import { parseCliFlags, readJsonFile } from './cli-and-fs.mjs'

export { readJsonFile as readJson }

/** 判断 candidate 是否严格位于 root 目录内部。 */
export function isInside(root, candidate) {
  const relative = path.relative(root, candidate)
  return (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  )
}

/** 校验暂存输出目录位于仓库根目录内，并返回基于真实仓库根目录的路径。 */
export function resolveStageRoot(
  repoRoot,
  canonicalRepoRoot,
  outputDir,
  defaultRelative,
  includePathInError = false
) {
  const requestedStageRoot = path.resolve(
    outputDir ?? path.join(repoRoot, defaultRelative)
  )
  const stageRelative = path.relative(repoRoot, requestedStageRoot)
  if (
    stageRelative.length === 0 ||
    stageRelative === '..' ||
    stageRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(stageRelative)
  ) {
    throw new Error(
      includePathInError
        ? `stage output must stay within repository root: ${requestedStageRoot}`
        : 'stage output must stay within repository root'
    )
  }
  return path.join(canonicalRepoRoot, stageRelative)
}

/** 校验依赖包的 os/cpu 字段是否匹配目标平台与架构。 */
export function packageAppliesToTarget(manifest, target) {
  function matches(values, actual) {
    if (!Array.isArray(values) || values.length === 0) return true
    const denied = values.includes(`!${actual}`)
    const positive = values.filter((entry) => !entry.startsWith('!'))
    return !denied && (positive.length === 0 || positive.includes(actual))
  }
  return (
    matches(manifest.os, target.platform) && matches(manifest.cpu, target.arch)
  )
}

/** 从指定消费包目录解析依赖包实例，并禁止符号链接逃逸仓库根目录。 */
export async function resolvePackageInstance(
  name,
  fromRoot,
  canonicalRepoRoot
) {
  const require = createRequire(path.join(fromRoot, 'package.json'))
  const candidates = []
  try {
    candidates.push(require.resolve(`${name}/package.json`))
  } catch {
    for (const searchPath of require.resolve.paths(name) ?? []) {
      candidates.push(path.join(searchPath, name, 'package.json'))
    }
    try {
      let current = path.dirname(require.resolve(name))
      while (current !== path.dirname(current)) {
        candidates.push(path.join(current, 'package.json'))
        current = path.dirname(current)
      }
    } catch {
      // 是否为可选依赖由调用方决定
    }
  }

  for (const candidate of candidates) {
    const info = await stat(candidate).catch(() => null)
    if (!info?.isFile()) continue
    const manifest = await readJsonFile(candidate, `package ${name}`)
    if (manifest.name !== name || typeof manifest.version !== 'string') continue
    const sourceRoot = await realpath(path.dirname(candidate))
    if (
      sourceRoot !== canonicalRepoRoot &&
      !isInside(canonicalRepoRoot, sourceRoot)
    ) {
      throw new Error(
        `resolved package ${name} escapes repository root: ${sourceRoot}`
      )
    }
    return {
      lexicalRoot: path.dirname(candidate),
      manifest,
      sourceRoot,
    }
  }
  return undefined
}

/** 计算 Node.js 从消费包向上查找某个依赖时的候选落点路径列表。 */
export function nodeLookupDestinations(consumerDestination, name) {
  const destinations = []
  let current = consumerDestination
  while (true) {
    if (path.posix.basename(current) !== 'node_modules') {
      destinations.push(path.posix.join(current, 'node_modules', name))
    }
    const parent = path.posix.dirname(current)
    if (parent === current || current === '.') break
    current = parent
  }
  destinations.push(path.posix.join('node_modules', name))
  return [...new Set(destinations.map((entry) => entry.replace(/^\.\//, '')))]
}

/** 判断该依赖包实例是否已被提升到仓库根 node_modules。 */
export async function isRootHoisted(repoRoot, name, sourceRoot) {
  const candidate = await realpath(
    path.join(repoRoot, 'node_modules', name)
  ).catch(() => null)
  return candidate === sourceRoot
}

/** 递归检查待复制目录中不存在逃逸仓库根的符号链接。 */
export async function assertSafeTree(
  sourceRoot,
  canonicalRepoRoot,
  options = {}
) {
  const visited = new Set()

  async function walk(directory) {
    const canonical = await realpath(directory)
    if (visited.has(canonical)) return
    visited.add(canonical)
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (options.skipNodeModules && entry.name === 'node_modules') continue
      const entryPath = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        const target = await realpath(entryPath).catch(() => null)
        if (
          !target ||
          (target !== canonicalRepoRoot && !isInside(canonicalRepoRoot, target))
        ) {
          throw new Error(
            `source symlink escapes repository root: ${entryPath}`
          )
        }
        const targetInfo = await stat(target)
        if (targetInfo.isDirectory()) await walk(target)
      } else if (entry.isDirectory()) {
        await walk(entryPath)
      }
    }
  }

  await walk(sourceRoot)
}

/** 规范化暂存目录权限位，并确保输出不包含任何符号链接。 */
export async function normalizeDirectoryModes(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      await chmod(entryPath, 0o755)
      await normalizeDirectoryModes(entryPath)
    } else {
      const info = await lstat(entryPath)
      if (info.isSymbolicLink()) {
        throw new Error(`staging emitted a symlink: ${entryPath}`)
      }
      await chmod(entryPath, (info.mode & 0o111) === 0 ? 0o644 : 0o755)
    }
  }
}

/** 安全复制目录（可跳过内部 node_modules 并应用过滤器），复制后规范权限位。 */
export async function copyTree(
  source,
  destination,
  canonicalRepoRoot,
  options = {}
) {
  await assertSafeTree(source, canonicalRepoRoot, options)
  await mkdir(path.dirname(destination), { recursive: true })
  await cp(source, destination, {
    recursive: true,
    dereference: true,
    filter: (candidate) => {
      const relative = path.relative(source, candidate)
      if (
        options.skipNodeModules &&
        (relative === 'node_modules' ||
          relative.startsWith(`node_modules${path.sep}`))
      ) {
        return false
      }
      return options.filter ? options.filter(relative) : true
    },
  })
  if (options.chmodRoot) await chmod(destination, 0o755)
  await normalizeDirectoryModes(destination)
}

/** 安全复制文件或目录（拒绝顶层符号链接）。 */
export async function copyPath(
  source,
  destination,
  canonicalRepoRoot,
  options = {}
) {
  const sourceInfo = await lstat(source)
  if (sourceInfo.isSymbolicLink()) {
    throw new Error(`top-level staging input is a symlink: ${source}`)
  }
  await mkdir(path.dirname(destination), { recursive: true })
  if (sourceInfo.isFile()) {
    await cp(source, destination)
    await chmod(destination, (sourceInfo.mode & 0o111) === 0 ? 0o644 : 0o755)
    return
  }
  if (!sourceInfo.isDirectory()) {
    throw new Error(`staging input is not a file or directory: ${source}`)
  }
  await copyTree(source, destination, canonicalRepoRoot, {
    ...options,
    chmodRoot: true,
  })
}

/** 针对 better-sqlite3 的单目标 prebuild 裁剪过滤器。 */
export function betterSqlite3PackageFilter(prebuildFileName) {
  const selected = `prebuilds/${prebuildFileName}`
  return pruneBuildOnly((relative) => {
    const portable = relative.replaceAll(path.sep, '/')
    return (
      portable === 'package.json' ||
      /^LICENSE(?:\..*)?$/i.test(portable) ||
      portable === 'lib' ||
      portable.startsWith('lib/') ||
      portable === 'prebuilds' ||
      portable === selected
    )
  })
}

/** 递归收集目录下所有 `.node` 原生模块文件。 */
export async function collectNativeModules(directory) {
  const files = []
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(entryPath)
      else if (entry.name.endsWith('.node')) files.push(entryPath)
    }
  }
  await walk(directory)
  return files.sort()
}

/** 校验暂存目录内所有 `.node` 二进制均匹配目标平台与架构。 */
export async function validateStagedNativeModules(
  directory,
  target,
  packageName,
  expectedSqlitePrebuildName
) {
  const nativeModules = await collectNativeModules(directory)
  for (const file of nativeModules) {
    await assertNativeBinaryTarget(file, target.platform, target.arch, {
      label: `${packageName} native module`,
    })
  }
  if (packageName === 'better-sqlite3') {
    const expected = expectedSqlitePrebuildName
      ? path.join(directory, 'prebuilds', expectedSqlitePrebuildName)
      : null
    if (
      nativeModules.length !== 1 ||
      (expected && nativeModules[0] !== expected)
    ) {
      throw new Error(
        `better-sqlite3 must stage exactly one ${target.key} prebuild`
      )
    }
  }
}

/** 统计暂存目录的文件数量与总字节数。 */
export async function inventoryTree(directory, options = {}) {
  let bytes = 0
  let files = 0
  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const entryPath = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(entryPath)
      else if (entry.isFile()) {
        bytes += (await stat(entryPath)).size
        files += 1
      } else if (options.rejectSymlinks) {
        throw new Error(`staged application contains a symlink: ${entryPath}`)
      } else {
        bytes += (await stat(entryPath)).size
        files += 1
      }
    }
  }
  await walk(directory)
  return { bytes, files }
}

/** 原子替换目标暂存目录，失败时自动回滚旧目录。 */
export async function replaceStageAtomically(stageRoot, temporaryRoot) {
  const backup = `${stageRoot}.previous-${process.pid}-${Date.now()}`
  let hadPrevious = false
  try {
    await rename(stageRoot, backup)
    hadPrevious = true
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  try {
    await rename(temporaryRoot, stageRoot)
  } catch (error) {
    if (hadPrevious) await rename(backup, stageRoot)
    throw error
  }
  if (hadPrevious) await rm(backup, { recursive: true })
}

/** 按 BFS 展开运行时依赖图并去重放置，返回排序后的 placement 列表、清单记录与可选忽略项。 */
export async function resolveDependencyGraph({
  repoRoot,
  canonicalRepoRoot,
  rootManifest,
  target,
  requiredRoots,
  optionalRoots = [],
  normalizeRelativePath,
}) {
  const placements = new Map()
  const queue = []
  const optionalOmissions = []

  async function addDependency(name, consumer, optional) {
    const instance = await resolvePackageInstance(
      name,
      consumer.sourceRoot,
      canonicalRepoRoot
    )
    if (!instance) {
      if (optional) {
        optionalOmissions.push({
          name,
          requestedBy: `${consumer.manifest.name}@${consumer.manifest.version}`,
        })
        return
      }
      throw new Error(
        `required dependency ${name} requested by ${consumer.manifest.name}@${consumer.manifest.version} is missing`
      )
    }
    if (!packageAppliesToTarget(instance.manifest, target)) {
      if (optional) {
        optionalOmissions.push({
          name,
          requestedBy: `${consumer.manifest.name}@${consumer.manifest.version}`,
        })
        return
      }
      throw new Error(
        `required dependency ${name} is incompatible with ${target.key}`
      )
    }

    for (const candidate of nodeLookupDestinations(
      consumer.destination,
      name
    )) {
      const existing = placements.get(candidate)
      if (existing?.sourceRoot === instance.sourceRoot) return
    }

    let destination = path.posix.join(
      consumer.destination,
      'node_modules',
      name
    )
    if (await isRootHoisted(repoRoot, name, instance.sourceRoot)) {
      destination = path.posix.join('node_modules', name)
    }
    destination = normalizeRelativePath(destination, `destination for ${name}`)
    const conflict = placements.get(destination)
    if (conflict) {
      if (conflict.sourceRoot === instance.sourceRoot) return
      throw new Error(
        `dependency placement conflict at ${destination}: ${conflict.manifest.version} vs ${instance.manifest.version}`
      )
    }
    const placement = { ...instance, destination }
    placements.set(destination, placement)
    queue.push(placement)
  }

  const rootConsumer = {
    destination: '.',
    manifest: rootManifest,
    sourceRoot: canonicalRepoRoot,
  }
  for (const name of requiredRoots) {
    await addDependency(name, rootConsumer, false)
  }
  for (const name of optionalRoots) {
    await addDependency(name, rootConsumer, true)
  }
  for (let index = 0; index < queue.length; index += 1) {
    const placement = queue[index]
    for (const name of Object.keys(
      placement.manifest.dependencies ?? {}
    ).sort()) {
      await addDependency(name, placement, false)
    }
    for (const name of Object.keys(
      placement.manifest.optionalDependencies ?? {}
    ).sort()) {
      await addDependency(name, placement, true)
    }
  }

  const sortedPlacements = [...placements.values()].sort((left, right) =>
    left.destination.localeCompare(right.destination)
  )
  const packageRecords = sortedPlacements.map((placement) => ({
    destination: placement.destination,
    name: placement.manifest.name,
    source: normalizeRelativePath(
      path.relative(canonicalRepoRoot, placement.sourceRoot),
      `source for ${placement.manifest.name}`
    ),
    version: placement.manifest.version,
  }))
  optionalOmissions.sort((left, right) =>
    `${left.name}\0${left.requestedBy}`.localeCompare(
      `${right.name}\0${right.requestedBy}`
    )
  )

  return {
    placements,
    sortedPlacements,
    packageRecords,
    optionalOmissions,
  }
}

/** 解析 staging 脚本命令行参数。 */
export function parseStageArguments(argv, valueFlags) {
  return parseCliFlags(argv, {
    booleanFlags: ['--strict'],
    valueFlags,
    label: 'staging argument',
  })
}
