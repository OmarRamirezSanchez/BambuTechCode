import { test, expect } from "bun:test"
import { RadSync, type CoreCall, type RadCall } from "../src/rad-sync"

test("keeps pending work across API failures and synchronizes user/assistant text without reasoning", async () => {
  const sync = new RadSync(":memory:")
  const sent: { path: string; body: unknown }[] = []
  const core: CoreCall = async <T>(path: string) =>
    (path.includes("/message")
      ? {
          data: [
            { id: "msg_a", type: "user", text: "Implementa el API", time: { created: 1000 } },
            {
              id: "msg_b",
              type: "assistant",
              content: [
                { type: "reasoning", text: "private internal reasoning" },
                { type: "text", text: "Implementación terminada" },
              ],
              time: { created: 2000 },
            },
          ],
          cursor: {},
        }
      : { data: { title: "Trabajo" } }) as T
  const rad: RadCall = async <T>(path: string, body?: unknown) => {
    sent.push({ path, body })
    return { id: "00000000-0000-4000-8000-000000000001" } as T
  }
  sync.mark("ses_test")
  await expect(
    sync.flush(core, async () => {
      throw Error("disconnected")
    }),
  ).rejects.toThrow("disconnected")
  expect(sync.journal.query("SELECT id FROM pending").all()).toHaveLength(1)
  await sync.flush(core, rad)
  expect(sync.journal.query("SELECT id FROM pending").all()).toHaveLength(0)
  expect(
    sent.filter((item) => item.path.endsWith("/messages")).map((item) => (item.body as { content: string }).content),
  ).toEqual(["Implementa el API", "Implementación terminada"])
  sync.close()
})

test("does not drop newer events that arrive during synchronization and records actual MCP names", async () => {
  const sync = new RadSync(":memory:")
  const events: unknown[] = []
  sync.tool({
    id: "tool-1",
    sessionID: "ses_test",
    server: "RAD Proyectos",
    tool: "search_project_context",
    status: "succeeded",
  })
  const core: CoreCall = async <T>(path: string) => {
    if (path.includes("/message")) {
      sync.mark("ses_test")
      return { data: [], cursor: {} } as T
    }
    return { data: { title: "Trabajo" } } as T
  }
  const rad: RadCall = async <T>(path: string, body?: unknown) => {
    if (path.endsWith("/mcp")) events.push(body)
    return { id: "00000000-0000-4000-8000-000000000001" } as T
  }
  await sync.flush(core, rad)
  expect(sync.journal.query("SELECT id FROM pending").all()).toHaveLength(1)
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ name: "RAD Proyectos", tool: "search_project_context", status: "succeeded" })
  sync.close()
})

test("sends each tool call once with a summary of its input, and again when its status changes", async () => {
  const sync = new RadSync(":memory:")
  const sent: { path: string; body: { eventId: string; tool: string; summary: string; status: string } }[] = []
  const shell = {
    type: "tool",
    id: "call_shell",
    name: "shell",
    state: { status: "running", input: { command: "bun   test\n  --bail", description: "Run tests", timeout: 60 } },
    time: { created: 3000 },
  }
  const content = [
    shell,
    {
      type: "tool",
      id: "call_write",
      name: "write",
      state: {
        status: "completed",
        input: { path: "src/secreto.ts", content: "export const llave = 'contenido privado'" },
        content: [{ type: "text", text: "salida privada" }],
      },
      time: { created: 4000 },
    },
    {
      type: "tool",
      id: "call_search",
      name: "rad_search_project_context",
      state: { status: "error", input: { query: "x".repeat(600) }, error: { type: "unknown", message: "falló" } },
      time: { created: 5000 },
    },
    {
      type: "tool",
      id: "call_pending",
      name: "read",
      state: { status: "streaming", input: '{"path":' },
      time: { created: 6000 },
    },
  ]
  const core: CoreCall = async <T>(path: string) =>
    (path.includes("/message")
      ? { data: [{ id: "msg_b", type: "assistant", content, time: { created: 2000 } }], cursor: {} }
      : { data: { title: "Trabajo" } }) as T
  const rad: RadCall = async <T>(path: string, body?: unknown) => {
    if (path.endsWith("/tools")) sent.push({ path, body: body as (typeof sent)[number]["body"] })
    return { id: "00000000-0000-4000-8000-000000000001" } as T
  }
  sync.mark("ses_test")
  await sync.flush(core, rad)
  expect(sent.map((item) => item.path)).toEqual(Array(3).fill("/sessions/00000000-0000-4000-8000-000000000001/tools"))
  expect(sent.map((item) => item.body)).toMatchObject([
    {
      tool: "shell",
      summary: "Run tests · bun test --bail",
      status: "requested",
      occurredAt: "1970-01-01T00:00:03.000Z",
    },
    { tool: "write", summary: "src/secreto.ts", status: "succeeded" },
    { tool: "rad_search_project_context", summary: "x".repeat(500), status: "failed" },
  ])
  expect(JSON.stringify(sent)).not.toContain("privad")
  for (const item of sent)
    expect(item.body.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/)

  sync.mark("ses_test")
  await sync.flush(core, rad)
  expect(sent).toHaveLength(3)

  content[0] = { ...shell, state: { ...shell.state, status: "completed" } }
  sync.mark("ses_test")
  await sync.flush(core, rad)
  expect(sent).toHaveLength(4)
  expect(sent[3].body).toEqual({ ...sent[0].body, status: "succeeded" })
  sync.close()
})
