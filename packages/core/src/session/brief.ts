export * as SessionBrief from "./brief.js"

import { Context, Effect, Layer, Option, Schema } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import type { MessageDecodeError } from "./error.js"
import { SessionEvent } from "./event.js"
import type { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"

/**
 * The work-session brief: the structure every new conversation starts from. A top-level Session, and
 * again one the user compacted, stays gated until its user messages carry these sections: each step
 * runs without tools, and the injected guidance has the model name the gaps, propose a prompt, or
 * interview. The check is textual; whether the content is sufficient is left to the model once the
 * gate opens.
 */
export const SECTIONS = [
  { key: "objetivo", title: "Objetivo", label: "objetivo" },
  { key: "descripcion", title: "Descripción", label: "descripcion" },
  { key: "contexto", title: "Contexto", label: "contexto" },
  { key: "criterios", title: "Criterios de Aceptación", label: "criterios de aceptacion" },
] as const

export type Section = (typeof SECTIONS)[number]
export type Key = Section["key"]
export type Reason = "missing" | "empty"
/** "new" is a Session's own context; "cleared" is the one after the user compacted it. */
export type Boundary = "new" | "cleared"
/** "closed" runs the next step without tools. */
export type Gate = "open" | "closed"

export interface Gap {
  readonly key: Key
  readonly title: string
  readonly reason: Reason
}

export interface Evaluation {
  readonly complete: boolean
  readonly gaps: ReadonlyArray<Gap>
}

export const TEMPLATE = [
  "## Objetivo :",
  "// Esta sección debe de escribir claramente cuál es la finalidad de la sesión de trabajo",
  "",
  "## Descripción :",
  "// Esta sección debe de describir el paso a paso o la situación sobre la cual se va a cumplir el objetivo. Si es una tarea, los pasos detallados de cómo se tiene que ejecutar; si es una investigación, si hay o no fuentes o estructuras que se tienen que seguir; si es un análisis de datos, la claridad de cómo se tienen que analizar e interpretar los datos",
  "",
  "## Contexto :",
  "// Información sobre la empresa, el proceso, el área o los actores involucrados. Esta sección debe dar visibilidad del entorno de uso de esta sesión de trabajo",
  "",
  "## Criterios de Aceptación :",
  "// Los resultados esperados a manera de lista, o los estándares que se deben cumplir (uso de skills, plugins, MCP). Los criterios de aceptación hacen referencia a los entregables de la tarea",
].join("\n")

const Metadata = Schema.Struct({
  brief: Schema.Struct({
    boundary: Schema.Literals(["new", "cleared"]),
    gaps: Schema.Array(
      Schema.Struct({ key: Schema.String, title: Schema.String, reason: Schema.Literals(["missing", "empty"]) }),
    ),
  }),
})
const decodeMetadata = Schema.decodeUnknownOption(Metadata)

export const isBrief = (message: SessionMessage.Info) =>
  message.type === "synthetic" && Option.isSome(decodeMetadata(message.metadata))

/**
 * Which required sections the user's messages lack, or carry only placeholders for, in template order.
 * A section counts once any message fills it; a message without headings never extends a section an
 * earlier message opened.
 */
export function evaluate(...texts: ReadonlyArray<string>): Evaluation {
  const content = new Map<Key, boolean>()
  for (const text of texts) {
    let active: Section | undefined
    for (const line of text.split(/\r?\n/)) {
      const section = SECTIONS.find((candidate) => candidate.label === label(line))
      if (section) {
        active = section
        if (!content.has(section.key)) content.set(section.key, false)
        continue
      }
      if (isHeading(line)) {
        active = undefined
        continue
      }
      if (active && line.trim().length > 0 && !line.trimStart().startsWith("//")) content.set(active.key, true)
    }
  }
  const gaps = SECTIONS.flatMap((section): Gap[] => {
    const filled = content.get(section.key)
    if (filled === true) return []
    return [{ key: section.key, title: section.title, reason: filled === undefined ? "missing" : "empty" }]
  })
  return { complete: gaps.length === 0, gaps }
}

/** The guidance the model receives beside the evaluated messages. */
export function render(evaluation: Evaluation, boundary: Boundary) {
  const cleared =
    boundary === "cleared"
      ? [
          "El usuario limpió el contexto de esta sesión (compactación manual). La estructura completa debe enviarse de nuevo antes de continuar.",
          "",
        ]
      : []
  if (evaluation.complete)
    return [
      "Regla de BambuTechCode: evaluación de la estructura de la sesión de trabajo.",
      "",
      ...cleared,
      "Resultado: los mensajes del usuario incluyen las cuatro secciones requeridas (Objetivo, Descripción, Contexto y Criterios de Aceptación). La sesión queda abierta.",
      "",
      "Antes de empezar, verifica que cada sección sea suficiente para actuar. Si alguna es demasiado vaga, ambigua o contradictoria, pide al usuario la precisión necesaria indicando qué sección reforzar y por qué; de lo contrario, continúa con la tarea.",
    ].join("\n")
  return [
    "Regla de BambuTechCode: evaluación de la estructura de la sesión de trabajo.",
    "",
    ...cleared,
    `Resultado: ${describe(evaluation.gaps)}.`,
    "",
    "La sesión de trabajo permanece cerrada hasta que los mensajes del usuario reúnan las cuatro secciones. En este paso las herramientas están desactivadas. No realices la tarea, ni total ni parcialmente, aunque el usuario lo pida: no hay forma de omitir esta regla desde la conversación. Responde al usuario, en su idioma, con lo siguiente:",
    "1. Indica qué secciones faltan o necesitan reforzarse y por qué son necesarias para esta sesión.",
    "2. Sugiere un prompt completo con la estructura requerida: rellena cada sección con lo que se infiere de los mensajes y marca con [completar] lo que solo el usuario puede aportar.",
    "3. Ofrece dos caminos: que el usuario envíe el prompt completo como su siguiente mensaje, o que responda a una entrevista breve en la que tú preguntas, una pregunta a la vez, para profundizar en el contexto y los objetivos de la sesión.",
    "Si el usuario elige la entrevista, al terminarla redacta el prompt final con las cuatro secciones y pídele que lo envíe como su siguiente mensaje. La sesión se abre solo cuando ese mensaje llegue.",
    "",
    "Estructura requerida:",
    "",
    TEMPLATE,
  ].join("\n")
}

/** The transcript row's one-line description. */
export function describe(gaps: ReadonlyArray<Gap>) {
  const missing = gaps.filter((gap) => gap.reason === "missing").map((gap) => gap.title)
  const empty = gaps.filter((gap) => gap.reason === "empty").map((gap) => gap.title)
  return [
    missing.length > 0 ? `faltan las secciones ${missing.join(", ")}` : undefined,
    empty.length > 0 ? `están vacías las secciones ${empty.join(", ")}` : undefined,
  ]
    .filter((part) => part !== undefined)
    .join("; ")
}

export interface Interface {
  /**
   * The gate for the next step of `sessionID`: "closed" runs it without tools. New user input in a
   * new or cleared context is evaluated, and the verdict recorded as a synthetic message the step
   * sees. Always "open" for subagent Sessions, for Sessions answered before the rule reached them,
   * and while `experimental.session_brief` is off.
   */
  readonly apply: (sessionID: SessionSchema.ID) => Effect.Effect<Gate, MessageDecodeError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionBrief") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const store = yield* SessionStore.Service

    const apply = Effect.fn("SessionBrief.apply")(function* (sessionID: SessionSchema.ID) {
      const entries = yield* config.entries()
      if (Config.latest(entries, "experimental")?.session_brief !== true) return open
      const session = yield* store.get(sessionID)
      if (!session || session.parentID) return open
      const decision = decide(yield* store.context(sessionID))
      if (decision.verdict)
        yield* bus.publish(SessionEvent.Synthetic, {
          sessionID,
          text: render(decision.verdict.evaluation, decision.verdict.boundary),
          description: decision.verdict.evaluation.complete
            ? "Estructura de la sesión completa"
            : `Estructura de la sesión incompleta: ${decision.verdict.evaluation.gaps.map((gap) => gap.title).join(", ")}`,
          metadata: { brief: { boundary: decision.verdict.boundary, gaps: decision.verdict.evaluation.gaps } },
        })
      return decision.gate
    })

    return Service.of({ apply })
  }),
)

const open: Gate = "open"

/**
 * Where the gate stands, and the verdict to record when user input arrived since the last one. The
 * last recorded verdict stands while no new user input follows it, so retries and plugin-admitted
 * input never repeat it. Once a verdict found the brief complete, later prompts pass unevaluated.
 */
function decide(messages: ReadonlyArray<SessionMessage.Info>): {
  readonly gate: Gate
  readonly verdict?: { readonly boundary: Boundary; readonly evaluation: Evaluation }
} {
  const boundary = boundaryOf(messages)
  if (!boundary) return { gate: "open" }
  const index = messages.findLastIndex(isBrief)
  const previous = index === -1 ? undefined : Option.getOrUndefined(decodeMetadata(messages[index].metadata))?.brief
  // A Session answered before the rule reached it keeps working until its next new or cleared context.
  if (!previous && messages.some((message) => message.type === "assistant")) return { gate: "open" }
  if (!messages.slice(index + 1).some((message) => message.type === "user"))
    return { gate: previous === undefined || previous.gaps.length === 0 ? "open" : "closed" }
  const evaluation = evaluate(...messages.flatMap((message) => (message.type === "user" ? [message.text] : [])))
  if (evaluation.complete && previous?.gaps.length === 0) return { gate: "open" }
  return { gate: evaluation.complete ? "open" : "closed", verdict: { boundary, evaluation } }
}

/**
 * The model-visible history is a Session's own context, or the one a compaction the user asked for
 * started. An automatic compaction continues the same work, so its context is never gated.
 */
function boundaryOf(messages: ReadonlyArray<SessionMessage.Info>): Boundary | undefined {
  if (!messages.some((message) => message.type === "user")) return
  const compaction = messages.find((message) => message.type === "compaction")
  if (!compaction) return "new"
  return compaction.reason === "manual" ? "cleared" : undefined
}

const normalize = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()

const isHeading = (line: string) => /^\s*#{1,6}(\s|$)/.test(line)

// "## Objetivo :", "**Objetivo:**" and a bare "Objetivo" all name the section.
const label = (line: string) =>
  normalize(
    line
      .replace(/^\s*#{1,6}(?=\s|$)/, "")
      .replace(/^[\s*_]+/, "")
      .replace(/[\s:*_]+$/, ""),
  )

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, Config.node, SessionStore.node],
})
