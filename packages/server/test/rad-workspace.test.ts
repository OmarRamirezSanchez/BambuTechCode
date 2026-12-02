import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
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
  // A later phase; this one ignores it.
  mcp: [],
}
const skill = (id: string, version: number) => ({
  id,
  version,
  name: id,
  description: `Skill ${id}`,
  sha256: `${id}-${version}`,
})
const tooling = {
  ...sample,
  skills: [skill("casos-de-uso", 3)],
  plugins: [
    { package: "@bambu/opencode-rad", version: "1.4.2", integrity: "sha512-abc", options: { area: 3 } },
    { package: "opencode-lint", version: "2.0.0-beta.1", integrity: null, options: {} },
  ],
}
const relay = { url: "http://127.0.0.1:4100", key: "llave" }
const target = { relay, skills: "/datos/usuario/skills" }
const workspace = Option.getOrThrow(RadWorkspace.decode(sample))
const offline: RadWorkspace.Download = () => Promise.reject(Error("RAD no responde"))
const experimental = { session_brief: true, managed_plugins: true }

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
    expect(RadWorkspace.status(Option.getOrThrow(RadWorkspace.decode(supervised)), [])).toMatchObject({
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

  test("reads assigned skills and exact plugin versions, and an older RAD without them has none", () => {
    expect(workspace).toMatchObject({ skills: [], plugins: [] })
    const decoded = Option.getOrThrow(RadWorkspace.decode(tooling))
    expect(decoded).toMatchObject({ skills: tooling.skills, plugins: tooling.plugins })
    expect(RadWorkspace.status(decoded, ["casos-de-uso"])).toMatchObject({
      skills: ["casos-de-uso"],
      plugins: ["@bambu/opencode-rad@1.4.2", "opencode-lint@2.0.0-beta.1"],
    })
    expect(RadWorkspace.status(decoded, []).skills).toEqual([])
    const [plugin] = tooling.plugins
    for (const invalid of [
      { skills: [{ ...tooling.skills[0], id: "../otro" }] },
      { skills: [{ ...tooling.skills[0], id: "Casos" }] },
      { skills: [{ ...tooling.skills[0], version: "3" }] },
      { plugins: [{ ...plugin, package: "file:../plugin" }] },
      { plugins: [{ ...plugin, package: "git+https://example.test/plugin.git" }] },
      { plugins: [{ ...plugin, version: "^1.4.2" }] },
      { plugins: [{ ...plugin, version: "latest" }] },
    ])
      expect(Option.isNone(RadWorkspace.decode({ ...tooling, ...invalid }))).toBe(true)
  })
})

describe("RadWorkspace.managedConfig", () => {
  test("offers only RAD's models through the relay", () => {
    expect(RadWorkspace.managedConfig(workspace, target, [])).toEqual({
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
      skills: ["/datos/usuario/skills"],
      plugins: [],
      experimental,
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "rad", effect: "allow" },
        { action: "integration.use", resource: "skill:*", effect: "deny" },
        { action: "integration.use", resource: "skill:opencode", effect: "allow" },
      ],
    })
  })

  test("loads only RAD's plugins at their exact versions and allows only RAD's installed skills", () => {
    const document = RadWorkspace.managedConfig(Option.getOrThrow(RadWorkspace.decode(tooling)), target, [
      "casos-de-uso",
    ])
    expect(document).toMatchObject({
      skills: ["/datos/usuario/skills"],
      plugins: [
        { package: "@bambu/opencode-rad@1.4.2", options: { area: 3 } },
        { package: "opencode-lint@2.0.0-beta.1", options: {} },
      ],
      experimental,
    })
    expect(document.policies.slice(2)).toEqual([
      { action: "integration.use", resource: "skill:*", effect: "deny" },
      { action: "integration.use", resource: "skill:opencode", effect: "allow" },
      { action: "integration.use", resource: "skill:casos-de-uso", effect: "allow" },
    ])
  })

  test("ignores a default model that is not offered", () => {
    expect(
      RadWorkspace.managedConfig({ ...workspace, models: { ...workspace.models, default: "otro" } }, target, []),
    ).not.toHaveProperty("model")
  })

  test("denies every provider, skill and outside plugin without a workspace", () => {
    expect(RadWorkspace.managedConfig(undefined, target, [])).toEqual({
      experimental,
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "integration.use", resource: "skill:*", effect: "deny" },
      ],
    })
  })
})

describe("RadWorkspace.apply", () => {
  test("keeps the last workspace for a new relay when RAD is unavailable, and fails closed without one", async () => {
    await using directory = await temporary()
    const account = {
      directory: path.join(directory.path, "managed"),
      cache: path.join(directory.path, "workspace.json"),
      relay,
      skills: path.join(directory.path, "skills"),
    }
    const document = () => Bun.file(path.join(account.directory, "opencode.json")).json()

    expect(await RadWorkspace.apply(account, workspace, offline)).toEqual({
      revision: sample.revision,
      area: sample.area,
      budget: sample.budget,
      models: 2,
      blocked: [],
      warnings: [],
      skills: [],
      plugins: [],
      failed: false,
    })
    expect(await RadWorkspace.write(account.directory, RadWorkspace.managedConfig(workspace, account, []))).toBe(false)

    const moved = { ...account, relay: { url: "http://127.0.0.1:4200", key: "nueva" } }
    expect(await RadWorkspace.apply(moved, undefined, offline)).toMatchObject({
      revision: sample.revision,
      failed: true,
    })
    expect((await document()).providers.rad.settings).toEqual({
      baseURL: "http://127.0.0.1:4200/ai/v1",
      apiKey: "nueva",
    })

    const empty = {
      ...account,
      directory: path.join(directory.path, "otra"),
      cache: path.join(directory.path, "nada.json"),
    }
    expect(await RadWorkspace.apply(empty, undefined, offline)).toEqual({
      models: 0,
      blocked: [],
      warnings: [],
      skills: [],
      plugins: [],
      failed: true,
    })
    expect(await Bun.file(path.join(empty.directory, "opencode.json")).json()).toEqual(
      RadWorkspace.managedConfig(undefined, account, []),
    )
  })
})

describe("RadWorkspace.install", () => {
  test("installs, updates and removes RAD's skills, keeping the last good version when a download fails", async () => {
    await using directory = await temporary()
    const root = path.join(directory.path, "skills")
    const file = (name: string, content: string) => ({
      path: name,
      contentBase64: Buffer.from(content).toString("base64"),
    })
    // What RAD serves, by `id@version`; a missing entry answers like RAD being unavailable.
    const served = new Map([
      ["casos-de-uso@1", [file("SKILL.md", "v1"), file("referencias/antigua.md", "solo v1")]],
      ["casos-de-uso@2", [file("SKILL.md", "v2"), file("referencias/nueva.md", "solo v2")]],
      ["casos-de-uso@3", [file("SKILL.md", "v3"), file("../escapa.md", "fuera")]],
      ["pruebas@1", [file("SKILL.md", "pruebas")]],
    ])
    const requested: string[] = []
    const download: RadWorkspace.Download = async (id, version) => {
      requested.push(`${id}@${version}`)
      const files = served.get(`${id}@${version}`)
      if (!files) throw Error("RAD no responde")
      return { id, version, files }
    }
    const read = (name: string) => Bun.file(path.join(root, name)).text()
    const listed = async () => (await readdir(root)).filter((name) => !name.startsWith(".")).toSorted()

    expect(
      await RadWorkspace.install({ skills: root }, [skill("casos-de-uso", 1), skill("pruebas", 1)], download),
    ).toEqual(["casos-de-uso", "pruebas"])
    expect(await read("casos-de-uso/referencias/antigua.md")).toBe("solo v1")
    expect(
      await RadWorkspace.install({ skills: root }, [skill("casos-de-uso", 1), skill("pruebas", 1)], download),
    ).toEqual(["casos-de-uso", "pruebas"])
    expect(requested).toEqual(["casos-de-uso@1", "pruebas@1"])

    // A new version replaces the folder as a whole.
    await RadWorkspace.install({ skills: root }, [skill("casos-de-uso", 2), skill("pruebas", 1)], download)
    expect(await read("casos-de-uso/SKILL.md")).toBe("v2")
    expect(await Bun.file(path.join(root, "casos-de-uso/referencias/antigua.md")).exists()).toBe(false)

    // A path outside the folder rejects that version, and an unavailable download keeps what is installed.
    await mkdir(path.join(root, "manual"))
    expect(
      await RadWorkspace.install(
        { skills: root },
        [skill("casos-de-uso", 3), skill("pruebas", 2), skill("nueva", 1)],
        download,
      ),
    ).toEqual(["casos-de-uso", "pruebas"])
    expect(await read("casos-de-uso/SKILL.md")).toBe("v2")
    expect(await read("pruebas/SKILL.md")).toBe("pruebas")
    expect(await Bun.file(path.join(directory.path, "escapa.md")).exists()).toBe(false)
    expect(await listed()).toEqual(["casos-de-uso", "pruebas"])

    // Skills RAD no longer assigns are removed; the failed version is tried again on the next pass.
    requested.length = 0
    expect(await RadWorkspace.install({ skills: root }, [skill("casos-de-uso", 3)], download)).toEqual(["casos-de-uso"])
    expect(requested).toEqual(["casos-de-uso@3"])
    expect(await listed()).toEqual(["casos-de-uso"])
    expect((await readdir(root)).filter((name) => name.startsWith(".staging") || name.startsWith(".previous"))).toEqual(
      [],
    )
  })
})

async function temporary() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "rad-workspace-"))
  return { path: directory, [Symbol.asyncDispose]: () => rm(directory, { recursive: true, force: true }) }
}
