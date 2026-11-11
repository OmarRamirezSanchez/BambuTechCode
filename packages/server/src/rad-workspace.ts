export * as RadWorkspace from "./rad-workspace"

import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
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

/** A skill ID names its folder, so it stays a single lowercase path segment. */
const SkillID = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/))

const Skill = Schema.Struct({
  id: SkillID,
  version: Count,
  name: Schema.String,
  description: Schema.String,
  /** Fingerprint of the version's archive; with the version, it tells whether the installed copy is current. */
  sha256: Schema.String,
})

/** Only exact registry versions, so a plugin spec can never name a tag, range, Git URL or local path. */
const Plugin = Schema.Struct({
  package: Schema.String.check(Schema.isPattern(/^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]{0,213}$/)),
  version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)),
  integrity: Schema.NullOr(Schema.String),
  options: Schema.Record(Schema.String, Schema.Unknown),
})

/** The part of RAD's `GET /code/workspace` this phase applies; MCP arrives in a later phase. */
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
  // A RAD without skills or plugins omits them.
  skills: Schema.Array(Skill).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  plugins: Schema.Array(Plugin).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
})
export type Workspace = typeof Workspace.Type

export const decode = Schema.decodeUnknownOption(Workspace)

/** RAD's `GET /code/skills/:id/:version`. */
const SkillFiles = Schema.Struct({
  id: SkillID,
  version: Count,
  files: Schema.Array(Schema.Struct({ path: Schema.String, contentBase64: Schema.String })),
})
const decodeFiles = Schema.decodeUnknownOption(SkillFiles)

/** What the skills folder holds, by skill ID. */
const Installed = Schema.Record(SkillID, Schema.Struct({ version: Count, sha256: Schema.String }))
type Installed = typeof Installed.Type
const decodeInstalled = Schema.decodeUnknownOption(Installed)

/** Reads one skill version from RAD with the user's token. */
export type Download = (id: string, version: number) => Promise<unknown>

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
  /** Names of RAD's skills installed for the account. */
  readonly skills: readonly string[]
  /** RAD's plugins for the account, as `package@version`. */
  readonly plugins: readonly string[]
  readonly failed: boolean
}

/** `installed` lists the IDs of the workspace's skills that are on disk. */
export function status(workspace: Workspace, installed: readonly string[]): Status {
  return {
    revision: workspace.revision,
    area: workspace.area,
    budget: workspace.budget,
    models: workspace.models.items.length,
    notice: workspace.notice,
    blocked: workspace.blocked,
    warnings: workspace.warnings,
    skills: workspace.skills.filter((skill) => installed.includes(skill.id)).map((skill) => skill.name),
    plugins: workspace.plugins.map((plugin) => `${plugin.package}@${plugin.version}`),
    failed: false,
  }
}

const denyAll = { action: "provider.use", resource: "*", effect: "deny" } as const
const denySkills = { action: "integration.use", resource: "skill:*", effect: "deny" } as const

/**
 * Skills the product ships that stay alongside RAD's: help about the app itself. The built-in `report` skill is left
 * out on purpose, because it publishes diagnostics to GitHub from a governed workspace.
 */
const BUILTIN_SKILLS = ["opencode"]

// A document's `experimental` replaces lower ones as a whole, so the runtime's session brief is repeated here.
const experimental = { session_brief: true, managed_plugins: true }

/**
 * The managed config document for an account. RAD's models become the only provider, reached through the
 * gateway's relay; without a workspace every provider is denied, so a RAD outage never opens other providers.
 * Plugins load only from this document, and skills only from RAD's installed ones plus the built-in ones.
 * `installed` lists the IDs of RAD's skills present in `target.skills`.
 */
export function managedConfig(
  workspace: Workspace | undefined,
  target: Pick<Target, "relay" | "skills">,
  installed: readonly string[],
) {
  if (!workspace) return { experimental, policies: [denyAll, denySkills] }
  const fallback = workspace.models.default
  return {
    providers: {
      rad: {
        name: "RAD",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `${target.relay.url}/ai/v1`, apiKey: target.relay.key },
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
    // The managed document is the last one listing skill sources, so a project or user skill with the same ID
    // never replaces RAD's.
    skills: [target.skills],
    plugins: workspace.plugins.map((plugin) => ({
      package: `${plugin.package}@${plugin.version}`,
      options: plugin.options,
    })),
    experimental,
    policies: [
      denyAll,
      { action: "provider.use", resource: "rad", effect: "allow" },
      denySkills,
      ...[...BUILTIN_SKILLS, ...installed].map((id) => ({
        action: "integration.use",
        resource: `skill:${id}`,
        effect: "allow",
      })),
    ],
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
  /**
   * Where RAD's skills are installed, one folder per skill. It sits outside the managed directory: a managed
   * `skills/` folder would be scanned before project skill sources and could be shadowed by them.
   */
  readonly skills: string
}

/**
 * Brings `target.skills` to the workspace's skills. A skill whose version or fingerprint changed is downloaded and
 * replaces its folder as a whole; folders RAD no longer assigns are removed. A failed download keeps the version
 * already installed. Returns the IDs installed afterwards.
 */
export async function install(target: Pick<Target, "skills">, skills: Workspace["skills"], download: Download) {
  const manifest = path.join(target.skills, ".installed.json")
  const recorded: Installed = await Bun.file(manifest)
    .json()
    .then(
      (data: unknown) => Option.getOrElse(decodeInstalled(data), () => ({})),
      () => ({}),
    )
  await mkdir(target.skills, { recursive: true, mode: 0o700 })
  // Dot entries are the manifest and in-flight replacements, which the skill scanner skips too.
  for (const entry of await readdir(target.skills))
    if (!entry.startsWith(".") && !skills.some((skill) => skill.id === entry))
      await rm(path.join(target.skills, entry), { recursive: true, force: true })
  const installed: Record<string, Installed[string]> = {}
  for (const skill of skills) {
    const folder = path.join(target.skills, skill.id)
    const present = await stat(folder).then(
      (info) => info.isDirectory(),
      () => false,
    )
    const current = present ? recorded[skill.id] : undefined
    const fresh = current?.version === skill.version && current.sha256 === skill.sha256
    const replaced =
      fresh ||
      (await replace(target.skills, skill, download).then(
        () => true,
        () => false,
      ))
    if (replaced) installed[skill.id] = { version: skill.version, sha256: skill.sha256 }
    else if (current) installed[skill.id] = current
  }
  const temp = `${manifest}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(installed))
  await rename(temp, manifest)
  return Object.keys(installed)
}

/** Downloads one skill version into a hidden folder, then swaps it in for the installed one. */
async function replace(root: string, skill: Workspace["skills"][number], download: Download) {
  const files = Option.getOrUndefined(decodeFiles(await download(skill.id, skill.version)))
  if (files?.id !== skill.id || files.version !== skill.version) throw Error("Unexpected skill version")
  const staging = path.join(root, `.staging-${randomUUID()}`)
  // Every path must land inside the skill's folder; one that does not rejects the whole version.
  const targets = files.files.map((file) => ({ file, target: path.resolve(staging, file.path) }))
  if (
    targets.some(
      (item) =>
        item.file.path.includes("\\") || path.isAbsolute(item.file.path) || !item.target.startsWith(staging + path.sep),
    )
  )
    throw Error("Skill file outside its folder")
  const written = await Promise.allSettled(
    targets.map(async (item) => {
      await mkdir(path.dirname(item.target), { recursive: true })
      await writeFile(item.target, Buffer.from(item.file.contentBase64, "base64"))
    }),
  )
  if (written.some((result) => result.status === "rejected")) {
    await rm(staging, { recursive: true, force: true })
    throw Error("Skill files could not be written")
  }
  const folder = path.join(root, skill.id)
  const previous = path.join(root, `.previous-${randomUUID()}`)
  const moved = await rename(folder, previous).then(
    () => true,
    () => false,
  )
  await rename(staging, folder)
  if (moved) await rm(previous, { recursive: true, force: true })
}

/**
 * Applies a freshly read workspace, or, when RAD could not be read, the last one kept in `cache`. The relay can
 * change between gateway processes, so the document is rebuilt either way; with neither, every provider is denied.
 * Skills are installed before the document allows them.
 */
export async function apply(target: Target, fresh: Workspace | undefined, download: Download): Promise<Status> {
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
  const installed = workspace ? await install(target, workspace.skills, download) : []
  await write(target.directory, managedConfig(workspace, target, installed))
  return {
    ...(workspace ? status(workspace, installed) : { models: 0, blocked: [], warnings: [], skills: [], plugins: [] }),
    failed: fresh === undefined,
  }
}
