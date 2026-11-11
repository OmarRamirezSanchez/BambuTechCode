import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http"
import https from "node:https"
import { createHash, randomUUID } from "node:crypto"
import { connect } from "node:net"
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import { Option, Schema } from "effect"
import { radRuntime } from "./rad-runtime"
import type { RadCall } from "./rad-sync"
import { RadWorkspace } from "./rad-workspace"

type Identity = { id: number; name: string; email: string }
type Account = { token: string; user: Identity }
type Managed = RadWorkspace.Target & { status: RadWorkspace.Status }
type Runtime = Awaited<ReturnType<typeof radRuntime>> & { account: Account; managed?: Managed }
export interface RadGatewayConfig {
  origin: string
  radOrigin: string
  api: string
  data: string
  assets: string
  vite?: string
  /** Base URL of RAD's AI gateway. When set, RAD's workspace decides each account's models. */
  ai?: string
  /** How often each account's workspace is read again, in milliseconds. Defaults to one minute. */
  refresh?: number
}

/** API routes that would let an account add MCP servers or config sources outside RAD's workspace. */
const MANAGED_ROUTES = [
  { method: "PUT", path: /^\/api\/experimental\/mcp\/[^/]+$/ },
  { method: "DELETE", path: /^\/api\/experimental\/mcp\/[^/]+$/ },
  { method: "*", path: /^\/api\/experimental\/client-mcp(\/|$)/ },
  { method: "POST", path: /^\/api\/experimental\/integration\/wellknown$/ },
  { method: "POST", path: /^\/api\/plugin\/update$/ },
]

/** API routes that start model work in the session they name; RAD's blocked sessions answer 403 to them. */
const WORK_ROUTES = [
  // A fork would carry the blocked conversation into a new session.
  { method: "POST", path: /^\/api\/session\/([^/]+)\/(?:prompt|command|synthetic|shell|compact|generate|fork)$/ },
  { method: "POST", path: /^\/api\/experimental\/session\/([^/]+)\/skill$/ },
  // Steering a queued input wakes the session.
  { method: "PATCH", path: /^\/api\/session\/([^/]+)\/inbox\/[^/]+$/ },
]

const local = (url: URL) => ["localhost", "127.0.0.1"].includes(url.hostname)

const failure = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }))

class RadError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super("RAD unavailable")
  }
}

export function createRadGateway(config: RadGatewayConfig) {
  const origin = new URL(config.origin).origin
  const radOrigin = new URL(config.radOrigin).origin
  if (!/^https:/.test(config.api) && !local(new URL(config.api))) throw Error("RAD API requires HTTPS")
  const ai = config.ai ? new URL(config.ai) : undefined
  if (ai && ai.protocol !== "https:" && !local(ai)) throw Error("RAD AI gateway requires HTTPS")
  const sessions = new Map<string, Account>()
  const challenges = new Map<string, number>()
  const runtimes = new Map<number, Promise<Runtime>>()
  const sockets = new Map<string, Set<{ destroy: () => void }>>()
  const cookie = (req: IncomingMessage, name: string) =>
    req.headers.cookie
      ?.split(";")
      .map((v) => v.trim())
      .find((v) => v.startsWith(name + "="))
      ?.slice(name.length + 1)
  const cookieHeader = (name: string, value: string, age: number) =>
    `${name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${origin.startsWith("https:") ? "; Secure" : ""}`
  const call =
    (account: Pick<Account, "token">): RadCall =>
    async <T>(endpoint: string, body?: unknown) => {
      const response = await fetch(config.api + endpoint, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: "Bearer " + account.token, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      })
      if (!response.ok)
        throw new RadError(
          response.status,
          await response.json().then(
            (data) => Option.getOrUndefined(failure(data))?.code,
            () => undefined,
          ),
        )
      return ((await response.json()) as { data: T }).data
    }
  const account = async (req: IncomingMessage) => {
    const key = cookie(req, "rad_code") ?? "",
      value = sessions.get(key)
    if (!value) return undefined
    const user = await call(value)<Identity>("/me").catch(() => undefined)
    if (!user) {
      sessions.delete(key)
      for (const socket of sockets.get(key) ?? []) socket.destroy()
      sockets.delete(key)
      return undefined
    }
    return { key, value: { ...value, user } }
  }
  const workspace = (value: Account) =>
    call(value)<unknown>("/code/workspace").then(
      (data) => Option.getOrUndefined(RadWorkspace.decode(data)),
      () => undefined,
    )
  const download =
    (value: Account): RadWorkspace.Download =>
    (id, version) =>
      call(value)<unknown>(`/code/skills/${id}/${version}`)
  // A config reload follows only when the written document changes, so unchanged revisions cost one read.
  const reapply = async (app: Runtime) => {
    if (!app.managed) return
    app.managed.status = await RadWorkspace.apply(app.managed, await workspace(app.account), download(app.account))
  }
  const start = async (value: Account, directory: string): Promise<Runtime> => {
    if (!relayPort) return { ...(await radRuntime(directory)), account: value }
    const key = randomUUID() + randomUUID()
    relayKeys.set(key, value.user.id)
    const target = {
      directory: path.join(directory, "managed"),
      cache: path.join(directory, "workspace.json"),
      relay: { url: `http://127.0.0.1:${await relayPort}`, key },
      skills: path.join(directory, "skills"),
    }
    // The first config the runtime loads must already be RAD's, so it never starts with other providers or plugins.
    const status = await RadWorkspace.apply(target, await workspace(value), download(value))
    return { ...(await radRuntime(directory, target.directory)), account: value, managed: { ...target, status } }
  }
  const runtime = (value: Account) => {
    const existing = runtimes.get(value.user.id)
    if (existing)
      return existing.then((item) => {
        item.account = value
        return item
      })
    // An environment change gets a separate history, even when user ids overlap.
    const issuer = createHash("sha256").update(config.api).digest("hex").slice(0, 16)
    const pending = start(value, path.join(config.data, issuer, String(value.user.id))).catch((error) => {
      runtimes.delete(value.user.id)
      throw error
    })
    runtimes.set(value.user.id, pending)
    return pending
  }
  const json = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" })
    res.end(JSON.stringify(value))
  }
  const body = async (req: IncomingMessage) => {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 20000) throw Error("Payload too large")
      chunks.push(Buffer.from(chunk))
    }
    return JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>
  }
  // Sends one of the user's governance actions to RAD and reads the workspace again so `/me` reflects it. RAD's
  // request errors keep RAD's code; anything else reads as unavailable, so RAD's body and the token never surface.
  const forward = async (res: ServerResponse, value: Account, endpoint: string, input: unknown) => {
    const result = await call(value)<unknown>(endpoint, input).then(
      (data) => ({ status: 200, body: data }),
      (error: unknown) =>
        error instanceof RadError && [400, 404, 409].includes(error.status)
          ? { status: error.status, body: { error: error.code ?? "RAD_REJECTED" } }
          : { status: 503, body: { error: "RAD_UNAVAILABLE" } },
    )
    if (result.status === 200)
      await runtimes
        .get(value.user.id)
        ?.then(reapply)
        .catch(() => {
          /* The next refresh reads the workspace again. */
        })
    json(res, result.status, result.body)
  }
  const proxy = (
    req: IncomingMessage,
    res: ServerResponse,
    target: string,
    authorization?: string,
    observe?: (response: IncomingMessage) => void,
  ) => {
    const headers = Object.fromEntries(
      Object.entries({
        ...req.headers,
        host: new URL(target).host,
        cookie: undefined,
        authorization,
        origin: undefined,
      }).filter(([, value]) => value !== undefined),
    )
    const url = new URL(req.url ?? "/", target)
    const send = url.protocol === "https:" ? https.request : request
    const upstream = send(url, { method: req.method, headers }, (response) => {
      observe?.(response)
      res.writeHead(response.statusCode ?? 502, { ...response.headers, "cache-control": "no-store" })
      response.pipe(res)
    })
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    res.on("close", () => upstream.destroy())
    req.pipe(upstream)
  }
  // Runtimes reach RAD's AI gateway only through this loopback relay. It accepts the account's relay key while the
  // account has an open RAD session and forwards with that user's RAD token, which never enters the runtime.
  const relayKeys = new Map<string, number>()
  const relay = createServer((req, res) => {
    const user = relayKeys.get(req.headers.authorization?.replace(/^Bearer /, "") ?? "")
    const active = user === undefined ? undefined : [...sessions.values()].findLast((item) => item.user.id === user)
    const url = new URL(req.url ?? "/", "http://relay")
    if (!ai || !active || user === undefined) {
      json(res, 401, { error: { code: "RAD_LOGIN_REQUIRED", message: "Inicia sesión con RAD para usar los modelos." } })
      return
    }
    if (!url.pathname.startsWith("/ai/")) {
      json(res, 404, { error: { code: "NOT_FOUND", message: "Ruta no disponible." } })
      return
    }
    // `proxy` resolves the path against the target's origin, so the AI gateway's own path prefix goes in front.
    req.url = ai.pathname.replace(/\/$/, "") + url.pathname + url.search
    // RAD names the session it blocked; prompts to it stop here before the next workspace refresh, which then
    // brings RAD's own record. The response itself passes through unchanged.
    proxy(req, res, ai.origin, "Bearer " + active.token, (response) => {
      const session = response.headers["x-rad-blocked-session"]
      if (response.statusCode !== 403 || typeof session !== "string") return
      void runtimes
        .get(user)
        ?.then((app) => {
          if (!app.managed || app.managed.status.blocked.some((item) => item.session === session)) return
          const blocked = { session, policy: "", at: new Date().toISOString(), reviewRequested: false }
          app.managed.status = { ...app.managed.status, blocked: [...app.managed.status.blocked, blocked] }
          return reapply(app)
        })
        .catch(() => {
          /* The next refresh reads RAD's blocks again. */
        })
    })
  })
  const relayPort = ai
    ? new Promise<number>((resolve, reject) => {
        relay.once("error", reject)
        relay.listen(0, "127.0.0.1", () => {
          const address = relay.address()
          if (!address || typeof address === "string") return reject(Error("Relay requires a TCP port"))
          resolve(address.port)
        })
      })
    : undefined
  const server = createServer((req, res) => {
    void (async () => {
      res.setHeader("Cache-Control", "no-store")
      res.setHeader("Referrer-Policy", "no-referrer")
      res.setHeader("X-Content-Type-Options", "nosniff")
      if (req.headers.host !== new URL(origin).host) {
        res.writeHead(403)
        res.end()
        return
      }
      if (req.headers.origin && req.headers.origin !== origin) {
        res.writeHead(403)
        res.end()
        return
      }
      const url = new URL(req.url ?? "/", origin),
        prefix = "/api/experimental/rad"
      if (url.origin !== origin) {
        json(res, 403, { error: "INVALID_TARGET" })
        return
      }
      req.url = url.pathname + url.search
      // Pairing would issue a core credential that bypasses RAD session revocation.
      if (url.pathname === "/api/pair" || url.pathname.startsWith("/auth/connect/")) {
        json(res, 403, { error: "RAD_LOGIN_REQUIRED" })
        return
      }
      if (req.method !== "GET" && req.method !== "HEAD" && req.headers.origin !== origin) {
        json(res, 403, { error: "ORIGIN_REQUIRED" })
        return
      }
      if (url.pathname === prefix + "/request" && req.method === "POST") {
        for (const [key, expires] of challenges) if (expires < Date.now()) challenges.delete(key)
        if (challenges.size >= 100) {
          json(res, 429, { error: "TRY_AGAIN" })
          return
        }
        const state = randomUUID()
        challenges.set(state, Date.now() + 300000)
        res.setHeader("Set-Cookie", cookieHeader("rad_challenge", state, 300))
        json(res, 200, { state, url: radOrigin + "/code-authorize#" + new URLSearchParams({ state, origin }) })
        return
      }
      if (url.pathname === prefix + "/login" && req.method === "POST") {
        const input = await body(req),
          challenge = cookie(req, "rad_challenge") ?? ""
        if (
          input.state !== challenge ||
          (challenges.get(challenge) ?? 0) < Date.now() ||
          typeof input.token !== "string"
        ) {
          json(res, 401, { error: "LOGIN_REQUIRED" })
          return
        }
        challenges.delete(challenge)
        const value: Account = { token: input.token, user: await call({ token: input.token })<Identity>("/me") }
        await call(value)("/logins", { id: randomUUID() })
        const key = randomUUID() + randomUUID()
        sessions.set(key, value)
        res.setHeader("Set-Cookie", [cookieHeader("rad_code", key, 28800), cookieHeader("rad_challenge", "", 0)])
        res.setHeader("Clear-Site-Data", '"cache", "storage"')
        json(res, 200, { user: value.user })
        return
      }
      if (url.pathname === prefix + "/logout" && req.method === "POST") {
        const key = cookie(req, "rad_code") ?? ""
        sessions.delete(key)
        for (const socket of sockets.get(key) ?? []) socket.destroy()
        sockets.delete(key)
        res.setHeader("Set-Cookie", cookieHeader("rad_code", "", 0))
        res.setHeader("Clear-Site-Data", '"cache", "storage"')
        json(res, 200, { loggedOut: true })
        return
      }
      const auth = await account(req)
      if (!auth) {
        if (url.pathname.startsWith("/api/")) {
          json(res, 401, { error: "LOGIN_REQUIRED" })
          return
        }
        res.setHeader("Content-Type", "text/html; charset=utf-8")
        res.end(loginPage(radOrigin))
        return
      }
      if (url.pathname === prefix + "/me") {
        const active = runtimes.get(auth.value.user.id),
          app = active ? await active : undefined
        const pending =
          app?.journal.journal.query<{ count: number }, []>("SELECT count(*) count FROM pending").get()?.count ?? 0
        json(res, 200, { user: auth.value.user, radOrigin, pending, workspace: app?.managed?.status })
        return
      }
      if (url.pathname === prefix + "/notice" && req.method === "POST") {
        const input = await body(req)
        if (!Number.isInteger(input.version)) {
          json(res, 400, { error: "INVALID_REQUEST" })
          return
        }
        await forward(res, auth.value, "/code/notice", { version: input.version })
        return
      }
      const review = /^\/api\/experimental\/rad\/sessions\/([^/]+)\/review$/.exec(url.pathname)
      if (review && req.method === "POST") {
        const input = await body(req)
        const message = input.message ?? ""
        if (!/^ses[\w-]{1,128}$/.test(review[1]) || typeof message !== "string" || message.length > 500) {
          json(res, 400, { error: "INVALID_REQUEST" })
          return
        }
        await forward(res, auth.value, `/code/sessions/${review[1]}/review`, { message })
        return
      }
      if (
        ai &&
        MANAGED_ROUTES.some(
          (route) => (route.method === "*" || route.method === req.method) && route.path.test(url.pathname),
        )
      ) {
        json(res, 403, { error: "RAD_MANAGED" })
        return
      }
      if (url.pathname.startsWith("/api/")) {
        const app = await runtime(auth.value)
        const work = WORK_ROUTES.filter((route) => route.method === req.method)
          .map((route) => route.path.exec(url.pathname)?.[1])
          .find((id) => id !== undefined)
        const blocked = work && app.managed?.status.blocked.find((item) => item.session === decodeURIComponent(work))
        if (blocked) {
          json(res, 403, { error: "RAD_SESSION_BLOCKED", policy: blocked.policy })
          return
        }
        const active = sockets.get(auth.key) ?? new Set()
        active.add(res)
        sockets.set(auth.key, active)
        res.on("close", () => active.delete(res))
        // Preserve unsynchronized transcripts until RAD has acknowledged their messages.
        if (req.method === "DELETE" && /^\/api\/session\/[^/]+$/.test(url.pathname)) {
          app.journal.mark(decodeURIComponent(url.pathname.split("/")[3]))
          await app.journal.flush(app.core, call(app.account))
          if (
            app.journal.journal
              .query("SELECT id FROM pending WHERE id=?")
              .get(decodeURIComponent(url.pathname.split("/")[3]))
          ) {
            json(res, 409, { error: "SYNC_PENDING" })
            return
          }
        }
        proxy(req, res, app.origin, app.authorization)
        return
      }
      if (config.vite) {
        proxy(req, res, config.vite)
        return
      }
      const file = path.resolve(config.assets, "." + decodeURIComponent(url.pathname))
      if (!file.startsWith(path.resolve(config.assets) + path.sep)) {
        res.writeHead(404)
        res.end()
        return
      }
      const exists = await stat(file)
        .then((info) => info.isFile())
        .catch(() => false)
      const target = exists ? file : path.join(config.assets, "index.html")
      const types: Record<string, string> = {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript",
        ".css": "text/css",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".woff2": "font/woff2",
        ".json": "application/json",
      }
      res.setHeader("Content-Type", types[path.extname(target)] ?? "application/octet-stream")
      res.end(await readFile(target))
    })().catch(() => {
      if (!res.headersSent) json(res, 503, { error: "RAD_UNAVAILABLE" })
      else res.end()
    })
  })
  server.on("upgrade", (req, socket, head) => {
    void (async () => {
      if (req.headers.host !== new URL(origin).host || req.headers.origin !== origin) {
        socket.destroy()
        return
      }
      const auth = await account(req)
      if (!auth) {
        socket.destroy()
        return
      }
      if (ai && MANAGED_ROUTES.some((route) => route.method === "*" && route.path.test(req.url?.split("?")[0] ?? ""))) {
        socket.destroy()
        return
      }
      const app = await runtime(auth.value),
        isApi = (req.url ?? "").startsWith("/api/")
      const target = new URL(isApi ? app.origin : (config.vite ?? app.origin))
      const upstream = connect(Number(target.port), target.hostname, () => {
        const headers = {
          ...req.headers,
          host: target.host,
          cookie: undefined,
          origin: undefined,
          authorization: isApi ? app.authorization : undefined,
        }
        upstream.write(
          `${req.method} ${req.url} HTTP/1.1\r\n` +
            Object.entries(headers)
              .filter(([, value]) => value !== undefined)
              .map(([key, value]) => `${key}: ${value}`)
              .join("\r\n") +
            "\r\n\r\n",
        )
        if (head.length) upstream.write(head)
        socket.pipe(upstream).pipe(socket)
      })
      const active = sockets.get(auth.key) ?? new Set()
      active.add(socket)
      sockets.set(auth.key, active)
      socket.on("close", () => {
        active.delete(socket)
        upstream.destroy()
      })
      upstream.on("error", () => socket.destroy())
      socket.on("error", () => upstream.destroy())
    })().catch(() => socket.destroy())
  })
  const timer = setInterval(() => {
    for (const entry of runtimes.values())
      void entry
        .then((app) => app.journal.flush(app.core, call(app.account)))
        .catch(() => {
          /* Pending identifiers stay in the journal for the next attempt. */
        })
  }, 5000)
  timer.unref()
  const refresher = ai
    ? setInterval(() => {
        for (const entry of runtimes.values())
          void entry.then(reapply).catch(() => {
            /* The last applied workspace stays in place until RAD answers again. */
          })
      }, config.refresh ?? 60000)
    : undefined
  refresher?.unref()
  return {
    server,
    close: async () => {
      clearInterval(timer)
      clearInterval(refresher)
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      if (relayPort) {
        relay.closeAllConnections()
        await new Promise<void>((resolve) => relay.close(() => resolve()))
      }
      for (const entry of runtimes.values()) await (await entry).close()
    },
  }
}

function loginPage(radOrigin: string) {
  const encoded = JSON.stringify(radOrigin).replace(/</g, "\\u003c")
  return `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>BambuTechCode · RAD</title><style>body{margin:0;background:#102b22;color:#edf7ee;font-family:inherit;min-height:100vh;display:grid;place-items:center}main{max-width:520px;margin:30px;padding:40px;border:1px solid #557a62;border-radius:20px;background:#18382b}small{letter-spacing:.15em;color:#b0d98c}h1{font-size:38px;line-height:1.2}p{line-height:1.7;color:#c1d7cb}button{padding:14px 22px;border:0;border-radius:8px;background:#b3e58d;color:#18382b;font:inherit;cursor:pointer}#status{min-height:24px}</style><main><small>BAMBU TECHSERVICES</small><h1>Tu espacio de trabajo, conectado a RAD.</h1><p>Inicia sesión para continuar en BambuTechCode. Tus conversaciones, sesiones y uso de MCP estarán disponibles en Gobernanza según tus permisos.</p><button id="login">Iniciar sesión con RAD</button><p id="status" role="status"></p></main><script>
  const button=document.getElementById('login'),status=document.getElementById('status');let popup,state;
  button.onclick=async()=>{popup=window.open('about:blank','rad-code-login');if(!popup){status.textContent='Permite las ventanas emergentes para iniciar sesión.';return}button.disabled=true;status.textContent='Continúa en la ventana de RAD.';try{const response=await fetch('/api/experimental/rad/request',{method:'POST'});if(!response.ok)throw Error();const data=await response.json();state=data.state;popup.location=data.url}catch{status.textContent='No se pudo conectar. Intenta nuevamente.';button.disabled=false}};
  window.addEventListener('message',async event=>{if(event.origin!==${encoded}||event.source!==popup||event.data?.type!=='rad-code-login'||event.data.state!==state)return;try{const response=await fetch('/api/experimental/rad/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({state,token:event.data.token})});if(!response.ok)throw Error();popup.close();location.replace('/')}catch{status.textContent='No se pudo validar la sesión de RAD.';button.disabled=false}});
  </script></html>`
}
