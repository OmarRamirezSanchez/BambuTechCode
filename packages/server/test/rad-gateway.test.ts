import { test, expect } from "bun:test"
import { createServer, type Server, type ServerResponse } from "node:http"
import { createHash } from "node:crypto"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { createRadGateway } from "../src/rad-gateway"

const firebase = { apiKey: "test-key", authDomain: "rad.example.test", projectId: "rad" }

// RAD's Google sign-in: a Firebase ID token for a member becomes their RAD session; other accounts are not members.
async function googleLogin(req: AsyncIterable<Buffer | string>, res: ServerResponse) {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const tokenId = (JSON.parse(Buffer.concat(chunks).toString()) as { tokenId: string }).tokenId
  res.setHeader("Content-Type", "application/json")
  if (!/^google-[ab]$/.test(tokenId)) {
    res.writeHead(404)
    res.end("{}")
    return
  }
  const token = tokenId.replace("google-", "user-")
  res.end(JSON.stringify({ data: { tokens: { accessToken: token, refreshToken: "refresh-" + token } } }))
}

test("requires RAD identity for APIs and isolates real core histories across accounts", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "rad-gateway-"))
  const assets = path.join(directory, "assets")
  await mkdir(assets)
  await writeFile(path.join(assets, "index.html"), "authenticated app")
  const upstream = createServer((req, res) => {
    if (req.url === "/auth/login") return googleLogin(req, res)
    const id = req.headers.authorization === "Bearer user-a" ? 1 : req.headers.authorization === "Bearer user-b" ? 2 : 0
    res.setHeader("Content-Type", "application/json")
    if (!id) {
      res.writeHead(401)
      res.end("{}")
      return
    }
    res.end(
      JSON.stringify({
        data:
          req.url === "/me"
            ? { id, name: `Test ${id}`, email: `${id}@example.test` }
            : { id: "recorded", recorded: true },
      }),
    )
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const address = upstream.address()
  if (!address || typeof address === "string") throw Error("No upstream")
  const origin = "http://localhost",
    gateway = createRadGateway({
      origin,
      radOrigin: "http://localhost:4318",
      api: `http://127.0.0.1:${address.port}`,
      data: path.join(directory, "users"),
      assets,
      firebase,
    })
  await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve))
  const bound = gateway.server.address()
  if (!bound || typeof bound === "string") throw Error("No gateway")
  const call = (endpoint: string, method = "GET", cookie = "", body?: unknown) =>
    fetch(`http://127.0.0.1:${bound.port}` + endpoint, {
      method,
      headers: { host: "localhost", origin, cookie, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const login = async (token: string) => {
    const challenge = await call("/api/experimental/rad/request", "POST")
    const data = await challenge.json()
    const response = await call("/api/experimental/rad/login", "POST", `rad_challenge=${data.state}`, {
      state: data.state,
      idToken: token.replace("user-", "google-"),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get("Set-Cookie")).toContain("HttpOnly")
    return response.headers
      .getSetCookie()
      .find((value) => value.startsWith("rad_code="))!
      .split(";")[0]
  }
  try {
    expect((await call("/api/session")).status).toBe(401)
    // A Google account without a RAD member cannot open a session.
    const outsider = (await (await call("/api/experimental/rad/request", "POST")).json()).state
    const refused = await call("/api/experimental/rad/login", "POST", `rad_challenge=${outsider}`, {
      state: outsider,
      idToken: "google-x",
    })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ error: "NOT_A_MEMBER" })
    const cookieA = await login("user-a")
    const created = await call("/api/session", "POST", cookieA, { title: "Only user A", location: { directory } })
    expect(created.status).toBe(200)
    const session = (await created.json()).data
    const cookieB = await login("user-b")
    expect((await call("/api/session/" + session.id, "GET", cookieB)).status).toBe(404)
    expect((await call("/api/session/" + session.id, "GET", cookieA)).status).toBe(200)
    expect((await call("/api/session/" + session.id, "DELETE", cookieA)).status).toBe(204)
    expect((await (await call("/api/experimental/rad/me", "GET", cookieA)).json()).pending).toBe(0)
    await call("/api/experimental/rad/logout", "POST", cookieA)
    expect((await call("/api/session", "GET", cookieA)).status).toBe(401)
  } finally {
    await gateway.close()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  }
}, 30000)

test("connects each RAD sign-in to BambuIAFrameWork and closes its console on sign-out", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "rad-gateway-ia-"))
  const assets = path.join(directory, "assets")
  await mkdir(assets)
  await writeFile(path.join(assets, "index.html"), "authenticated app")
  const listen = async (server: ReturnType<typeof createServer>) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    if (!address || typeof address === "string") throw Error("No address")
    return `http://127.0.0.1:${address.port}`
  }
  const rad = createServer((req, res) => {
    if (req.url === "/auth/login") return googleLogin(req, res)
    res.setHeader("Content-Type", "application/json")
    if (req.headers.authorization !== "Bearer user-a") {
      res.writeHead(401)
      res.end("{}")
      return
    }
    res.end(JSON.stringify({ data: req.url === "/me" ? { id: 1, name: "Test 1", email: "1@example.test" } : {} }))
  })
  const calls = { exchange: [] as unknown[], config: [] as (string | undefined)[], logout: [] as unknown[] }
  const framework = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const input = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    res.setHeader("Content-Type", "application/json")
    if (req.url === "/auth/exchange" && req.headers.authorization === "Bearer user-a") {
      calls.exchange.push(input)
      res.end(
        JSON.stringify({
          data: {
            token: `console-${calls.exchange.length}`,
            expiresAt: "2099-01-01T00:00:00.000Z",
            refreshToken: `refresh-${calls.exchange.length}`,
            refreshExpiresAt: "2099-01-01T00:00:00.000Z",
            consoleId: "6f1d1f43-2b52-4a43-9d3e-0f3f1e4f5a10",
            user: { id: 1, name: "Test 1", email: "1@example.test" },
          },
        }),
      )
      return
    }
    if (req.url === "/v1/config") {
      calls.config.push(req.headers.authorization)
      res.end(
        JSON.stringify({
          providers: {
            "bambu-ia": {
              name: "BambuIAFrameWork",
              canonical: "amazon-bedrock",
              package: "@opencode/ai/providers/amazon-bedrock",
              settings: { baseURL: `${frameworkOrigin}/v1/bedrock`, region: "us-east-1", auth: "bearer" },
              models: { sonnet: { name: "Claude Sonnet 5.5", modelID: "us.anthropic.claude-sonnet-5-5-v1:0" } },
            },
          },
          policies: [
            { action: "provider.use", resource: "*", effect: "deny" },
            { action: "provider.use", resource: "bambu-ia", effect: "allow" },
          ],
        }),
      )
      return
    }
    if (req.url === "/auth/logout") {
      calls.logout.push(input)
      res.end(JSON.stringify({ data: { loggedOut: true } }))
      return
    }
    res.writeHead(401)
    res.end("{}")
  })
  const radOrigin = await listen(rad)
  const frameworkOrigin = await listen(framework)
  const previous = process.env.BAMBU_IA_ORIGIN
  process.env.BAMBU_IA_ORIGIN = frameworkOrigin
  const origin = "http://localhost",
    gateway = createRadGateway({
      origin,
      radOrigin: "http://localhost:4318",
      api: radOrigin,
      data: path.join(directory, "users"),
      assets,
      firebase,
    })
  const bound = await listen(gateway.server)
  const call = (endpoint: string, method = "GET", cookie = "", body?: unknown) =>
    fetch(bound + endpoint, {
      method,
      headers: { host: "localhost", origin, cookie, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const login = async () => {
    const challenge = await (await call("/api/experimental/rad/request", "POST")).json()
    const response = await call("/api/experimental/rad/login", "POST", `rad_challenge=${challenge.state}`, {
      state: challenge.state,
      idToken: "google-a",
    })
    return response.headers
      .getSetCookie()
      .find((value) => value.startsWith("rad_code="))!
      .split(";")[0]
  }
  try {
    const cookie = await login()
    const credentials = (await (await call("/api/credential", "GET", cookie)).json()).data
    expect(credentials).toMatchObject([
      {
        integrationID: "bambu-ia",
        label: "1@example.test",
        active: true,
        value: { type: "oauth", methodID: "rad", access: "console-1", refresh: "refresh-1" },
      },
    ])
    // The RAD token stays in the gateway; the runtime only holds the Framework console.
    expect(JSON.stringify(credentials)).not.toContain("user-a")
    expect(calls.exchange).toEqual([{ consoleName: "BambuTechCode" }])
    expect((await (await call("/api/experimental/rad/me", "GET", cookie)).json()).framework).toBe("connected")

    // The governed runtime offers only the Framework's provider once its config arrives.
    const deadline = Date.now() + 15000
    const available = async (): Promise<string[]> => {
      const body = (await (await call("/api/provider", "GET", cookie)).json()) as { data: { id: string }[] }
      const ids = body.data.map((provider) => provider.id)
      if (ids.includes("bambu-ia") || Date.now() > deadline) return ids
      await Bun.sleep(50)
      return available()
    }
    expect(await available()).toEqual(["bambu-ia"])
    expect(calls.config).toContain("Bearer console-1")
    expect(calls.exchange).toHaveLength(1)

    await call("/api/experimental/rad/logout", "POST", cookie)
    expect(calls.logout).toEqual([{ refreshToken: "refresh-1" }])

    // A new sign-in opens a new console instead of reusing the closed one.
    const again = await login()
    const replaced = (await (await call("/api/credential", "GET", again)).json()).data
    expect(replaced).toMatchObject([{ integrationID: "bambu-ia", value: { access: "console-2" } }])
    expect(calls.exchange).toEqual([{ consoleName: "BambuTechCode" }, { consoleName: "BambuTechCode" }])
  } finally {
    if (previous === undefined) delete process.env.BAMBU_IA_ORIGIN
    else process.env.BAMBU_IA_ORIGIN = previous
    await gateway.close()
    await new Promise<void>((resolve) => rad.close(() => resolve()))
    await new Promise<void>((resolve) => framework.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  }
}, 30000)

test("applies RAD's workspace per account and relays model calls with the user's RAD token", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "rad-workspace-gateway-"))
  const assets = path.join(directory, "assets")
  const project = path.join(directory, "project")
  await mkdir(assets)
  await mkdir(project)
  await writeFile(path.join(assets, "index.html"), "authenticated app")
  const skill = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}`
  // Project skills: one RAD does not assign, and two copies of RAD's skill that must not replace it.
  for (const [file, content] of [
    [".opencode/skills/proyecto/SKILL.md", skill("proyecto", "Skill del proyecto")],
    [".opencode/skills/casos-de-uso/SKILL.md", skill("casos-de-uso", "Copia del proyecto")],
    ["equipo/casos-de-uso/SKILL.md", skill("casos-de-uso", "Copia del equipo")],
    ["opencode.json", JSON.stringify({ skills: ["./equipo"] })],
  ]) {
    await mkdir(path.dirname(path.join(project, file)), { recursive: true })
    await writeFile(path.join(project, file), content)
  }
  const workspace = { revision: 1, models: ["modelo-a"] }
  const model = (id: string) => ({ id, name: id, contextWindow: 32000, maxOutput: 4000, tools: true })
  const upstream = createServer((req, res) => {
    if (req.url === "/auth/login") return googleLogin(req, res)
    const id = req.headers.authorization === "Bearer user-a" ? 1 : req.headers.authorization === "Bearer user-b" ? 2 : 0
    res.setHeader("Content-Type", "application/json")
    // User B's workspace never answers, so that account must start without any provider.
    if (!id || (id === 2 && req.url === "/code/workspace")) {
      res.writeHead(id ? 503 : 401)
      res.end("{}")
      return
    }
    const data =
      req.url === "/code/workspace"
        ? {
            revision: String(workspace.revision),
            area: { id: 3, name: "Desarrollo" },
            models: { default: "modelo-a", items: workspace.models.map(model) },
            skills: [{ id: "casos-de-uso", version: 1, name: "Casos de uso", description: "De RAD", sha256: "v1" }],
          }
        : req.url === "/code/skills/casos-de-uso/1"
          ? {
              id: "casos-de-uso",
              version: 1,
              files: [
                {
                  path: "SKILL.md",
                  contentBase64: Buffer.from(skill("casos-de-uso", "Casos de uso de RAD")).toString("base64"),
                },
              ],
            }
          : req.url === "/me"
            ? { id, name: `Test ${id}`, email: `${id}@example.test` }
            : { id: "recorded" }
    res.end(JSON.stringify({ data }))
  })
  const calls: { authorization?: string; path?: string; model?: string }[] = []
  const ai = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
    req.on("end", () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString()) : {}
      calls.push({ authorization: req.headers.authorization, path: req.url, model: body.model })
      const chunk = (delta: object, finish: string | null, usage?: object) =>
        "data: " +
        JSON.stringify({
          id: "c1",
          object: "chat.completion.chunk",
          created: 0,
          model: body.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      res.end(
        [
          chunk({ role: "assistant", content: "Hola" }, null),
          chunk({}, "stop", { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }),
          "data: [DONE]",
          "",
        ].join("\n\n"),
      )
    })
  })
  const upstreamPort = await listen(upstream)
  const aiPort = await listen(ai)
  const api = `http://127.0.0.1:${upstreamPort}`
  const origin = "http://localhost"
  const gateway = createRadGateway({
    origin,
    radOrigin: "http://localhost:4318",
    api,
    data: path.join(directory, "users"),
    assets,
    firebase,
    ai: `http://127.0.0.1:${aiPort}/rad-ai`,
    refresh: 100,
  })
  const port = await listen(gateway.server)
  const call = (endpoint: string, method = "GET", cookie = "", body?: unknown) =>
    fetch(`http://127.0.0.1:${port}` + endpoint, {
      method,
      headers: { host: "localhost", origin, cookie, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const login = async (token: string) => {
    const challenge = await (await call("/api/experimental/rad/request", "POST")).json()
    const response = await call("/api/experimental/rad/login", "POST", `rad_challenge=${challenge.state}`, {
      state: challenge.state,
      idToken: token.replace("user-", "google-"),
    })
    return response.headers
      .getSetCookie()
      .find((value) => value.startsWith("rad_code="))!
      .split(";")[0]
  }
  const models = async (cookie: string) => {
    const response = await call(`/api/model?location[directory]=${encodeURIComponent(project)}`, "GET", cookie)
    const listed: { providerID: string; id: string }[] = (await response.json()).data
    return listed.map((item) => `${item.providerID}/${item.id}`)
  }
  const skills = async (cookie: string) => {
    const response = await call(`/api/skill?location[directory]=${encodeURIComponent(project)}`, "GET", cookie)
    const listed: { id: string; description?: string }[] = (await response.json()).data
    return Object.fromEntries(listed.map((item) => [item.id, item.description]))
  }
  const managed = async (user: number) =>
    Bun.file(
      path.join(
        directory,
        "users",
        createHash("sha256").update(api).digest("hex").slice(0, 16),
        String(user),
        "managed",
        "opencode.json",
      ),
    ).json()
  try {
    const cookieA = await login("user-a")
    expect(
      await until(
        () => models(cookieA),
        (listed) => listed.length > 0,
      ),
    ).toEqual(["rad/modelo-a"])
    expect((await (await call("/api/experimental/rad/me", "GET", cookieA)).json()).workspace).toEqual({
      revision: "1",
      area: { id: 3, name: "Desarrollo" },
      models: 1,
      blocked: [],
      warnings: [],
      skills: ["Casos de uso"],
      plugins: [],
      failed: false,
    })
    // RAD's skill and the built-in help skill load, but not the built-in report skill; project skills do not, even with the same ID as RAD's.
    const available = await until(
      () => skills(cookieA),
      (listed) => listed["casos-de-uso"] !== undefined,
    )
    expect(Object.keys(available).toSorted()).toEqual(["casos-de-uso", "opencode"])
    expect(available["casos-de-uso"]).toBe("Casos de uso de RAD")

    const created = await call("/api/session", "POST", cookieA, {
      location: { directory: project },
      model: { providerID: "rad", id: "modelo-a" },
    })
    const session = (await created.json()).data
    expect((await call(`/api/session/${session.id}/prompt`, "POST", cookieA, { text: "Hola" })).status).toBe(200)
    expect(
      await until(
        () => Promise.resolve(calls),
        (seen) => seen.length > 0,
      ),
    ).toContainEqual({
      authorization: "Bearer user-a",
      path: "/rad-ai/ai/v1/chat/completions",
      model: "modelo-a",
    })

    workspace.revision = 2
    workspace.models = ["modelo-a", "modelo-a2"]
    expect(
      await until(
        () => models(cookieA),
        (listed) => listed.length === 2,
      ),
    ).toEqual(["rad/modelo-a", "rad/modelo-a2"])

    expect((await call("/api/experimental/mcp/externo", "PUT", cookieA, {})).status).toBe(403)

    const cookieB = await login("user-b")
    expect(await models(cookieB)).toEqual([])
    expect((await (await call("/api/experimental/rad/me", "GET", cookieB)).json()).workspace).toEqual({
      models: 0,
      blocked: [],
      warnings: [],
      skills: [],
      plugins: [],
      failed: true,
    })
    expect(await skills(cookieB)).toEqual({})

    const settings = (await managed(1)).providers.rad.settings
    const relay = (key: string) =>
      fetch(`${settings.baseURL}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "modelo-a", messages: [] }),
      })
    expect((await relay("desconocida")).status).toBe(401)
    expect((await relay(settings.apiKey)).status).toBe(200)
    await call("/api/experimental/rad/logout", "POST", cookieA)
    expect((await relay(settings.apiKey)).status).toBe(401)
  } finally {
    await gateway.close()
    await Promise.all([upstream, ai].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
    await rm(directory, { recursive: true, force: true })
  }
  // Boots two real core runtimes, runs one model step and waits for a workspace refresh.
}, 60000)

test("stops work in sessions RAD blocked, learns blocks from the AI gateway, and forwards notice and review", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "rad-policies-gateway-"))
  const assets = path.join(directory, "assets")
  const project = path.join(directory, "project")
  await mkdir(assets)
  await mkdir(project)
  await writeFile(path.join(assets, "index.html"), "authenticated app")
  const at = "2026-11-10T10:00:00.000Z"
  const blocks = [{ session: "ses_rad_blocked", policy: "Uso personal", at, reviewRequested: false }]
  const notice = { version: 2, text: "Tus conversaciones con IA se supervisan.", accepted: false }
  const received: { method?: string; url?: string; authorization?: string; body: unknown }[] = []
  const upstream = createServer((req, res) => {
    if (req.url === "/auth/login") return googleLogin(req, res)
    const chunks: Buffer[] = []
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
    req.on("end", () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
      received.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body })
      res.setHeader("Content-Type", "application/json")
      if (req.headers.authorization !== "Bearer user-a") {
        res.writeHead(401)
        res.end("{}")
        return
      }
      const reply = (status: number, value: unknown) => {
        res.writeHead(status)
        res.end(JSON.stringify(status === 200 ? { data: value } : value))
      }
      if (req.url === "/me") return reply(200, { id: 1, name: "Test 1", email: "1@example.test" })
      if (req.url === "/code/workspace")
        return reply(200, {
          revision: "1",
          models: {
            default: "modelo-a",
            items: [{ id: "modelo-a", name: "Modelo A", contextWindow: 32000, maxOutput: 4000, tools: true }],
          },
          notice,
          blocked: blocks,
          warnings: [{ session: null, policy: "Se ocultó: Llave de acceso de AWS", at }],
        })
      if (req.url === "/code/notice") {
        if (body.version !== notice.version) return reply(409, { code: "NOTICE_OUTDATED" })
        notice.accepted = true
        return reply(200, { accepted: true })
      }
      const review = /^\/code\/sessions\/([^/]+)\/review$/.exec(req.url ?? "")
      if (review) {
        const block = blocks.find((item) => item.session === review[1])
        if (!block) return reply(404, { code: "BLOCK_NOT_FOUND" })
        block.reviewRequested = true
        return reply(200, { requested: true })
      }
      reply(200, { id: "recorded" })
    })
  })
  const calls: { authorization?: string; session?: string | string[] }[] = []
  const ai = createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      const session = req.headers["x-opencode-session-id"]
      calls.push({ authorization: req.headers.authorization, session })
      if (session === "ses_rad_relay") {
        // RAD records the block before it answers, so its workspace lists it from now on.
        if (!blocks.some((item) => item.session === session))
          blocks.push({ session, policy: "Exposición de información", at, reviewRequested: false })
        res.writeHead(403, { "Content-Type": "application/json", "X-RAD-Blocked-Session": session })
        res.end(
          JSON.stringify({
            error: {
              message: "Esta sesión está bloqueada por la política «Exposición de información».",
              type: "content_policy_violation",
              code: "POLICY_BLOCKED",
            },
          }),
        )
        return
      }
      const chunk = (delta: object, finish: string | null) =>
        "data: " +
        JSON.stringify({
          id: "c1",
          object: "chat.completion.chunk",
          created: 0,
          model: "modelo-a",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      res.end([chunk({ role: "assistant", content: "Hola" }, null), chunk({}, "stop"), "data: [DONE]", ""].join("\n\n"))
    })
  })
  const origin = "http://localhost"
  const gateway = createRadGateway({
    origin,
    radOrigin: "http://localhost:4318",
    api: `http://127.0.0.1:${await listen(upstream)}`,
    data: path.join(directory, "users"),
    assets,
    firebase,
    ai: `http://127.0.0.1:${await listen(ai)}/rad-ai`,
    // No refresh runs during the test, so every block below comes from the start or from the AI gateway.
    refresh: 3600000,
  })
  const port = await listen(gateway.server)
  const call = (endpoint: string, method = "GET", cookie = "", body?: unknown) =>
    fetch(`http://127.0.0.1:${port}` + endpoint, {
      method,
      headers: { host: "localhost", origin, cookie, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  try {
    const challenge = await (await call("/api/experimental/rad/request", "POST")).json()
    const cookie = (
      await call("/api/experimental/rad/login", "POST", `rad_challenge=${challenge.state}`, {
        state: challenge.state,
        idToken: "google-a",
      })
    ).headers
      .getSetCookie()
      .find((value) => value.startsWith("rad_code="))!
      .split(";")[0]
    const me = async () => (await (await call("/api/experimental/rad/me", "GET", cookie)).json()).workspace
    const create = async (id?: string) =>
      (
        await (
          await call("/api/session", "POST", cookie, {
            id,
            location: { directory: project },
            model: { providerID: "rad", id: "modelo-a" },
          })
        ).json()
      ).data.id as string
    const prompt = (session: string) => call(`/api/session/${session}/prompt`, "POST", cookie, { text: "Hola" })
    expect(
      await until(
        async () =>
          (await (await call(`/api/model?location[directory]=${encodeURIComponent(project)}`, "GET", cookie)).json())
            .data.length,
        (count) => count > 0,
      ),
    ).toBe(1)
    expect(await me()).toMatchObject({
      notice,
      blocked: blocks,
      warnings: [{ session: null, policy: "Se ocultó: Llave de acceso de AWS", at }],
    })

    const free = await create()
    const blocked = await create("ses_rad_blocked")
    expect(blocked).toBe("ses_rad_blocked")
    for (const [route, body] of [
      ["prompt", { text: "Hola" }],
      ["shell", { command: "ls" }],
      ["compact", {}],
    ] as const) {
      const response = await call(`/api/session/${blocked}/${route}`, "POST", cookie, body)
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: "RAD_SESSION_BLOCKED", policy: "Uso personal" })
    }
    expect((await call(`/api/session/${blocked}`, "GET", cookie)).status).toBe(200)
    expect((await call(`/api/session/${blocked}/interrupt`, "POST", cookie)).status).toBe(200)

    expect((await prompt(free)).status).toBe(200)
    expect(
      await until(
        () => Promise.resolve(calls),
        (seen) => seen.some((item) => item.session === free),
      ),
    ).toContainEqual({ authorization: "Bearer user-a", session: free })

    const relayed = await create("ses_rad_relay")
    expect((await prompt(relayed)).status).toBe(200)
    expect(
      await until(me, (workspace) => workspace.blocked.some((item: { session: string }) => item.session === relayed)),
    ).toMatchObject({ blocked: [{ session: blocked }, { session: relayed }] })
    expect((await prompt(relayed)).status).toBe(403)
    expect((await prompt(free)).status).toBe(200)

    const outdated = await call("/api/experimental/rad/notice", "POST", cookie, { version: 1 })
    expect(outdated.status).toBe(409)
    expect(await outdated.json()).toEqual({ error: "NOTICE_OUTDATED" })
    const accepted = await call("/api/experimental/rad/notice", "POST", cookie, { version: 2 })
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ accepted: true })
    expect((await me()).notice.accepted).toBe(true)

    const requested = await call(`/api/experimental/rad/sessions/${blocked}/review`, "POST", cookie, {
      message: "Era trabajo del proyecto",
    })
    expect(requested.status).toBe(200)
    expect(await requested.json()).toEqual({ requested: true })
    expect((await me()).blocked[0]).toMatchObject({ session: blocked, reviewRequested: true })
    const missing = await call("/api/experimental/rad/sessions/ses_desconocida/review", "POST", cookie, {})
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: "BLOCK_NOT_FOUND" })
    expect((await call("/api/experimental/rad/sessions/otra/review", "POST", cookie, {})).status).toBe(400)
    expect(received.filter((item) => item.method === "POST" && item.url?.startsWith("/code/"))).toEqual([
      { method: "POST", url: "/code/notice", authorization: "Bearer user-a", body: { version: 1 } },
      { method: "POST", url: "/code/notice", authorization: "Bearer user-a", body: { version: 2 } },
      {
        method: "POST",
        url: "/code/sessions/ses_rad_blocked/review",
        authorization: "Bearer user-a",
        body: { message: "Era trabajo del proyecto" },
      },
      {
        method: "POST",
        url: "/code/sessions/ses_desconocida/review",
        authorization: "Bearer user-a",
        body: { message: "" },
      },
    ])

    expect((await call(`/api/session/${blocked}`, "DELETE", cookie)).status).toBe(204)
  } finally {
    await gateway.close()
    await Promise.all([upstream, ai].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
    await rm(directory, { recursive: true, force: true })
  }
  // Boots a real core runtime and runs model steps through the relay.
}, 60000)

function listen(server: Server) {
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") return reject(Error("No TCP address"))
      resolve(address.port)
    })
  })
}

async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  deadline = Date.now() + 20000,
): Promise<T> {
  const value = await read()
  if (done(value) || Date.now() > deadline) return value
  await Bun.sleep(50)
  return until(read, done, deadline)
}
