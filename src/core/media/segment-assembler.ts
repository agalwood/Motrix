import { constants, createReadStream, createWriteStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'

export interface AssembleArgs {
  outPath: string
  /** When set, write only to an existing, empty task reservation. */
  reservedBytes?: number
  initPath?: string
  partPaths: string[]
}

export async function assembleSegments(args: AssembleArgs): Promise<void> {
  const { outPath, initPath, partPaths } = args

  // A single pipeline owns the output listeners for the whole transfer.
  // Chaining hundreds of pipelines onto one destination leaks listeners.
  async function* chunks() {
    if (initPath) yield* createReadStream(initPath)
    for (const partPath of partPaths) yield* createReadStream(partPath)
  }
  if (args.reservedBytes === undefined) {
    await pipeline(chunks(), createWriteStream(outPath))
    return
  }
  // Don't recreate or truncate a reservation replaced while downloading.
  const file = await open(
    outPath,
    constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0)
  )
  try {
    const before = await file.stat()
    if (!before.isFile() || before.size !== 0 || before.nlink !== 1)
      throw new Error('Invalid media output reservation')
    await file.writeFile(chunks())
    if ((await file.stat()).size !== args.reservedBytes)
      throw new Error('Incomplete media output')
  } finally {
    await file.close()
  }
}
