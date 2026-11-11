export * as RadWorkspace from "./rad-workspace"

import { mkdir, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect, Option, Schema } from "effect"

/** Model IDs become config keys and `rad/<id>` references, so they stay within URL-safe characters. */
const ModelID = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/))
const Count = Schema.Int.check(Schema.isGreaterThan(0))

const Model = Schema.Struct({
  id: ModelID,
  name: Schema.String,
  contextWindow: Count,
  maxOutput: Count,
  tools: Schema.Boolean,
  input: Schema.optional(Schema.Array(Schema.String)),
  reasoning: Schema.optional(Schema.Boolean),
})

const Budget = Schema.Struct({
  period: Schema.String,
  limitUsd: Schema.Number,
  spentUsd: Schema.Number,
  resetsAt: Schema.String,
})

/** The supervision notice each person accepts before RAD's AI gateway takes their calls. */
const Notice = Schema.Struct({ version: Schema.Int, text: Schema.String, accepted: Schema.Boolean })

/** An active block; `session` is the BambuTechCode session ID. */
const Blocked = Schema.Struct({
  session: Schema.String,
  policy: Schema.String,
  at: Schema.String,
  reviewRequested: Schema.Boolean,
})

const Warning = Schema.Struct({ session: Schema.NullOr(Schema.String), policy: Schema.String, at: Schema.String })

/** The part of RAD's `GET /code/workspace` this phase applies; skills, plugins and MCP arrive in later phases. */
export const Workspace = Schema.Struct({
  revision: Schema.String,
  area: Schema.optional(Schema.Struct({ id: Schema.Int, name: Schema.String })),
  budget: Schema.optional(Budget),
  models: Schema.Struct({
    default: Schema.optional(ModelID),
    items: Schema.Array(Model),
  }),
  notice: Schema.optional(Notice),
  // A RAD without usage policies omits both lists.
  blocked: Schema.Array(Blocked).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  warnings: Schema.Array(Warning).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
})
export type Workspace = typeof Workspace.Type

export const decode = Schema.decodeUnknownOption(Workspace)

export interface Relay {
  readonly url: string
  readonly key: string
}

/** What `/api/experimental/rad/me` reports about the account's last synchronization. */
export interface Status {
  readonly revision?: string
  readonly area?: Workspace["area"]
  readonly budget?: Workspace["budget"]
  readonly models: number
  readonly notice?: Workspace["notice"]
  readonly blocked: Workspace["blocked"]
  readonly warnings: Workspace["warnings"]
  readonly failed: boolean
}

export function status(workspace: Workspace): Status {
  return {
    revision: workspace.revision,
    area: workspace.area,
    budget: workspace.budget,
    models: workspace.models.items.length,
    notice: workspace.notice,
    blocked: workspace.blocked,
    warnings: workspace.warnings,
    failed: false,
  }
}

const denyAll = { action: "provider.use", resource: "*", effect: "deny" } as const

/**
 * The managed config document for an account. RAD's models become the only provider, reached through the
 * gateway's relay; without a workspace every provider is denied, so a RAD outage never opens other providers.
 */
export function managedConfig(workspace: Workspace | undefined, relay: Relay) {
  if (!workspace) return { policies: [denyAll] }
  const fallback = workspace.models.default
  return {
    providers: {
      rad: {
        name: "RAD",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `${relay.url}/ai/v1`, apiKey: relay.key },
        models: Object.fromEntries(
          workspace.models.items.map((model) => [
            model.id,
            {
              name: model.name,
              limit: { context: model.contextWindow, output: model.maxOutput },
              capabilities: {
                tools: model.tools,
                input: model.input ?? ["text"],
                output: ["text"],
                reasoning: { supported: model.reasoning === true },
              },
            },
          ]),
        ),
      },
    },
    ...(fallback && workspace.models.items.some((model) => model.id === fallback) ? { model: `rad/${fallback}` } : {}),
    policies: [denyAll, { action: "provider.use", resource: "rad", effect: "allow" }],
  }
}

/**
 * Writes `opencode.json` into the managed directory atomically and only when its content changed, so an unchanged
 * revision never triggers a config reload. Returns whether the file changed.
 */
export async function write(directory: string, document: unknown) {
  const file = path.join(directory, "opencode.json")
  const text = JSON.stringify(document, null, 2) + "\n"
  const current = Bun.file(file)
  if ((await current.exists()) && (await current.text()) === text) return false
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  // The document carries the account's relay key.
  await writeFile(temp, text, { mode: 0o600 })
  await rename(temp, file)
  return true
}

export interface Target {
  /** The runtime's managed-config directory. */
  readonly directory: string
  /** Where the last workspace RAD returned is kept, outside the watched managed directory. */
  readonly cache: string
  readonly relay: Relay
}

/**
 * Applies a freshly read workspace, or, when RAD could not be read, the last one kept in `cache`. The relay can
 * change between gateway processes, so the document is rebuilt either way; with neither, every provider is denied.
 */
export async function apply(target: Target, fresh: Workspace | undefined): Promise<Status> {
  if (fresh) {
    await mkdir(path.dirname(target.cache), { recursive: true })
    await writeFile(target.cache, JSON.stringify(fresh))
  }
  const workspace =
    fresh ??
    (await Bun.file(target.cache)
      .json()
      .then(
        (data: unknown) => Option.getOrUndefined(decode(data)),
        () => undefined,
      ))
  await write(target.directory, managedConfig(workspace, target.relay))
  return { ...(workspace ? status(workspace) : { models: 0, blocked: [], warnings: [] }), failed: fresh === undefined }
}
