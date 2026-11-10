import { test, expect } from "bun:test"
import { createServer, type Server } from "node:http"
import { createHash } from "node:crypto"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { createRadGateway } from "../src/rad-gateway"

test("requires RAD identity for APIs and isolates real core histories across accounts", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "rad-gateway-"))
  const assets = path.join(directory, "assets")
  await mkdir(assets)
  await writeFile(path.join(assets, "index.html"), "authenticated app")
  const upstream = createServer((req, res) => {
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
      token,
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

test("applies RAD's workspace per account and relays model calls with the user's RAD token", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "rad-workspace-gateway-"))
  const assets = path.join(directory, "assets")
  const project = path.join(directory, "project")
  await mkdir(assets)
  await mkdir(project)
  await writeFile(path.join(assets, "index.html"), "authenticated app")
  const workspace = { revision: 1, models: ["modelo-a"] }
  const model = (id: string) => ({ id, name: id, contextWindow: 32000, maxOutput: 4000, tools: true })
  const upstream = createServer((req, res) => {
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
      token,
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
      failed: false,
    })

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
      failed: true,
    })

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
