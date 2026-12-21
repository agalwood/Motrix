import type { CommandHandlerMap } from '@shared/protocol/handler-types'
import {
  buildCorePluginCommands,
  type CorePluginCommandContext,
} from './plugin-commands'
import {
  buildCoreSettingsAndSystemCommands,
  type CoreSettingsAndSystemCommandContext,
} from './settings-and-system-commands'
import {
  buildCoreTaskCommands,
  type CoreTaskCommandContext,
  type CoreTaskCommandsResult,
} from './task-commands'

export type CoreCommandContext = CoreTaskCommandContext &
  CoreSettingsAndSystemCommandContext &
  CorePluginCommandContext

export interface CoreCommandsBundle extends CoreTaskCommandsResult {
  handlers: CommandHandlerMap
}

/** 聚合任务、系统设置与插件三大共享命令域，供 Electron 与 Server 宿主组合使用。 */
export function buildCoreCommandHandlers(
  ctx: CoreCommandContext
): CoreCommandsBundle {
  const taskBundle = buildCoreTaskCommands(ctx)
  return {
    ...taskBundle,
    handlers: {
      ...taskBundle.handlers,
      ...buildCoreSettingsAndSystemCommands(ctx),
      ...buildCorePluginCommands(ctx),
    },
  }
}
