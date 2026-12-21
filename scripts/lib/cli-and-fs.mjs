import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

/** 计算字节缓冲区的 SHA-256 十六进制摘要。 */
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 读取并解析 JSON 文件，失败时抛出带语义标签的错误。 */
export async function readJsonFile(filePath, label = 'JSON file') {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'))
  } catch (error) {
    throw new Error(`${label} is unreadable: ${filePath}`, { cause: error })
  }
}

/** 递归收集目录下所有普通文件（按路径名稳定排序）。 */
export async function walkFiles(root) {
  const result = []
  async function visit(current, relative) {
    const entries = await readdir(current, { withFileTypes: true }).catch(
      () => []
    )
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const absolute = path.join(current, entry.name)
      const nextRelative = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) await visit(absolute, nextRelative)
      else if (entry.isFile()) {
        const info = await stat(absolute)
        result.push({ absolute, path: nextRelative, bytes: info.size })
      }
    }
  }
  await visit(root, '')
  return result
}

/** 校验值为非 null 普通对象。 */
export function assertRecord(value, label) {
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new Error(`${label} must be an object`)
  }
  return value
}

/** 校验对象键集合与期望列表完全一致（不多不少）。 */
export function assertExactKeys(value, expected, label) {
  const actual = Object.keys(value).sort()
  if (isDeepStrictEqual(actual, [...expected].sort())) return
  const unknown = actual.filter((key) => !expected.includes(key))
  const missing = expected.filter((key) => !actual.includes(key))
  if (unknown.length > 0) {
    throw new Error(`${label} has unknown key: ${unknown.join(', ')}`)
  }
  throw new Error(`${label} is missing key: ${missing.join(', ')}`)
}

/** 校验值为非负安全整数。 */
export function assertInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`)
  }
  return value
}

/** 校验值为严格去重且字典序排列的字符串数组。 */
export function assertSortedUniqueStrings(
  value,
  label,
  { nonEmpty = false } = {}
) {
  if (
    !Array.isArray(value) ||
    value.some(
      (entry) => typeof entry !== 'string' || (nonEmpty && entry.length === 0)
    )
  ) {
    throw new Error(
      nonEmpty
        ? `${label} must be an array of non-empty strings`
        : `${label} must be an array of strings`
    )
  }
  const sorted = [...new Set(value)].sort()
  if (!isDeepStrictEqual(value, sorted)) {
    throw new Error(`${label} must contain unique strings in sorted order`)
  }
  return value
}

/** 从导入说明符解析 npm 包名（支持 scoped 包）。 */
export function packageNameFromSpecifier(specifier) {
  if (
    typeof specifier !== 'string' ||
    specifier.length === 0 ||
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('node:') ||
    specifier.startsWith('#')
  ) {
    return undefined
  }
  const parts = specifier.split('/')
  if (specifier.startsWith('@')) {
    return parts.length >= 2 && parts[1] ? `${parts[0]}/${parts[1]}` : undefined
  }
  return parts[0] || undefined
}

/** 规范化相对路径并禁止越出根目录。 */
export function normalizeRelativePath(value, label = 'path') {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`)
  }
  const normalized = path.posix.normalize(value.replaceAll('\\', '/'))
  if (
    path.posix.isAbsolute(normalized) ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    throw new Error(`${label} must stay within its root: ${value}`)
  }
  return normalized.replace(/^\.\//, '')
}

/** 递归按字典序重排 JSON 对象键，便于稳定序列化与快照对比。 */
export function sortJson(value) {
  if (Array.isArray(value)) return value.map((entry) => sortJson(entry))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortJson(value[key])])
    )
  }
  return value
}

/** 以稳定键序格式化 JSON 字符串（2 空格缩进 + 末尾换行）。 */
export function stringifySortedJson(value) {
  return `${JSON.stringify(sortJson(value), null, 2)}\n`
}

/**
 * 轻量命令行选项解析器（返回 Map）：
 * - `booleanFlags`: 无值布尔开关集合（如 `--strict`）
 * - `valueFlags`: 单值选项集合（如 `--platform`, `--arch`）
 * - `label`: 报错信息中的参数类别名称（默认 `argument`）
 */
export function parseCliFlags(argv, options = {}) {
  const booleanFlags = new Set(options.booleanFlags ?? [])
  const valueFlags = new Set(options.valueFlags ?? [])
  const label = options.label ?? 'argument'
  const values = new Map()

  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index]
    if (option === '--' && index === 0) continue
    if (booleanFlags.has(option)) {
      values.set(option, true)
      continue
    }
    if (!valueFlags.has(option)) {
      throw new Error(`unknown ${label}: ${option}`)
    }
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) {
      throw new Error(`missing value for ${label}: ${option}`)
    }
    if (values.has(option)) {
      throw new Error(`duplicate ${label}: ${option}`)
    }
    values.set(option, value)
    index += 1
  }
  return values
}

/**
 * 解析 `--key value` 风格参数为普通对象（键名不含 `--` 前缀）。
 */
export function parseOptionObject(argv, allowedKeys, requiredKeys = []) {
  const allowed = new Set(allowedKeys)
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (index === 0 && argument === '--') continue
    if (!argument.startsWith('--')) {
      throw new Error(`unknown argument: ${argument}`)
    }
    const key = argument.slice(2)
    if (!allowed.has(key)) {
      throw new Error(`unknown option: --${key}`)
    }
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) {
      throw new Error(`missing value for --${key}`)
    }
    options[key] = value
    index += 1
  }
  for (const key of requiredKeys) {
    if (!options[key]) throw new Error(`--${key} is required`)
  }
  return options
}
