import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { Option } from "effect"
import { RadWorkspace } from "../src/rad-workspace"

const sample = {
  revision: "2026-11-09T10:00:00Z",
  area: { id: 3, name: "Desarrollo" },
  budget: { period: "2026-11", limitUsd: 50, spentUsd: 36, resetsAt: "2026-12-01T06:00:00Z" },
  models: {
    default: "gpt-5",
    items: [
      {
        id: "gpt-5",
        name: "ChatGPT 5",
        contextWindow: 400000,
        maxOutput: 128000,
        tools: true,
        input: ["text", "image"],
        reasoning: true,
      },
      { id: "deepseek-chat", name: "DeepSeek", contextWindow: 128000, maxOutput: 8000, tools: true },
    ],
  },
  // Later phases; this phase ignores them.
  skills: [{ id: "casos-de-uso", version: "3", name: "Casos de uso" }],
  plugins: [],
  mcp: [],
}
const relay = { url: "http://127.0.0.1:4100", key: "llave" }
const workspace = Option.getOrThrow(RadWorkspace.decode(sample))

describe("RadWorkspace.decode", () => {
  test("accepts RAD's workspace and rejects unusable models", () => {
    expect(workspace.models.items.map((model) => model.id)).toEqual(["gpt-5", "deepseek-chat"])
    expect(Option.isNone(RadWorkspace.decode({ ...sample, models: undefined }))).toBe(true)
    for (const id of ["../otro", "con espacio", "a/b", ""])
      expect(
        Option.isNone(RadWorkspace.decode({ ...sample, models: { items: [{ ...sample.models.items[1], id }] } })),
      ).toBe(true)
    expect(
      Option.isNone(
        RadWorkspace.decode({ ...sample, models: { items: [{ ...sample.models.items[1], contextWindow: 0 }] } }),
      ),
    ).toBe(true)
  })

  test("reads usage policies, and an older RAD without them has no blocks or warnings", () => {
    expect(workspace).toMatchObject({ blocked: [], warnings: [] })
    expect(workspace.notice).toBeUndefined()
    const supervised = {
      ...sample,
      notice: { version: 2, text: "Tus conversaciones se supervisan.", accepted: false },
      blocked: [{ session: "ses_a", policy: "Uso personal", at: "2026-11-10T10:00:00Z", reviewRequested: true }],
      warnings: [
        { session: null, policy: "Se ocultó: Llave de acceso de AWS", at: "2026-11-09T10:00:00Z" },
        { session: "ses_b", policy: "Exposición de información", at: "2026-11-09T11:00:00Z" },
      ],
    }
    expect(RadWorkspace.status(Option.getOrThrow(RadWorkspace.decode(supervised)))).toMatchObject({
      notice: supervised.notice,
      blocked: supervised.blocked,
      warnings: supervised.warnings,
    })
    for (const invalid of [
      { blocked: [{ ...supervised.blocked[0], session: 1 }] },
      { warnings: [{ policy: "Sin fecha" }] },
      { notice: { version: "2", text: "", accepted: false } },
    ])
      expect(Option.isNone(RadWorkspace.decode({ ...supervised, ...invalid }))).toBe(true)
  })
})

describe("RadWorkspace.managedConfig", () => {
  test("offers only RAD's models through the relay", () => {
    expect(RadWorkspace.managedConfig(workspace, relay)).toEqual({
      providers: {
        rad: {
          name: "RAD",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "http://127.0.0.1:4100/ai/v1", apiKey: "llave" },
          models: {
            "gpt-5": {
              name: "ChatGPT 5",
              limit: { context: 400000, output: 128000 },
              capabilities: { tools: true, input: ["text", "image"], output: ["text"], reasoning: { supported: true } },
            },
            "deepseek-chat": {
              name: "DeepSeek",
              limit: { context: 128000, output: 8000 },
              capabilities: { tools: true, input: ["text"], output: ["text"], reasoning: { supported: false } },
            },
          },
        },
      },
      model: "rad/gpt-5",
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "rad", effect: "allow" },
      ],
    })
  })

  test("ignores a default model that is not offered", () => {
    expect(
      RadWorkspace.managedConfig({ ...workspace, models: { ...workspace.models, default: "otro" } }, relay),
    ).not.toHaveProperty("model")
  })

  test("denies every provider without a workspace", () => {
    expect(RadWorkspace.managedConfig(undefined, relay)).toEqual({
      policies: [{ action: "provider.use", resource: "*", effect: "deny" }],
    })
  })
})

describe("RadWorkspace.apply", () => {
  test("keeps the last workspace for a new relay when RAD is unavailable, and fails closed without one", async () => {
    await using directory = await temporary()
    const target = {
      directory: path.join(directory.path, "managed"),
      cache: path.join(directory.path, "workspace.json"),
      relay,
    }
    const document = () => Bun.file(path.join(target.directory, "opencode.json")).json()

    expect(await RadWorkspace.apply(target, workspace)).toEqual({
      revision: sample.revision,
      area: sample.area,
      budget: sample.budget,
      models: 2,
      blocked: [],
      warnings: [],
      failed: false,
    })
    expect(await RadWorkspace.write(target.directory, RadWorkspace.managedConfig(workspace, relay))).toBe(false)

    const moved = { ...target, relay: { url: "http://127.0.0.1:4200", key: "nueva" } }
    expect(await RadWorkspace.apply(moved, undefined)).toMatchObject({ revision: sample.revision, failed: true })
    expect((await document()).providers.rad.settings).toEqual({
      baseURL: "http://127.0.0.1:4200/ai/v1",
      apiKey: "nueva",
    })

    const empty = {
      ...target,
      directory: path.join(directory.path, "otra"),
      cache: path.join(directory.path, "nada.json"),
    }
    expect(await RadWorkspace.apply(empty, undefined)).toEqual({ models: 0, blocked: [], warnings: [], failed: true })
    expect(await Bun.file(path.join(empty.directory, "opencode.json")).json()).toEqual(
      RadWorkspace.managedConfig(undefined, relay),
    )
  })
})

async function temporary() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "rad-workspace-"))
  return { path: directory, [Symbol.asyncDispose]: () => rm(directory, { recursive: true, force: true }) }
}
