import { For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"

type Budget = { limitUsd: number; spentUsd: number; resetsAt: string }

type Notice = { version: number; text: string; accepted: boolean }

type Blocked = { session: string; policy: string; at: string; reviewRequested: boolean }

type Warning = { session: string | null; policy: string; at: string }

/** What the notice and review routes take. */
type Action = { version: number } | { message: string }

/**
 * The RAD session of a governed BambuTechCode: who signed in, the BambuIAFrameWork connection and the history still
 * to copy to RAD. The desktop's main process holds the session; on the web, the RAD gateway on this origin does.
 */
export function createRadAccount() {
  const platform = usePlatform()

  const [state, setState] = createStore<{
    governed: boolean
    name: string
    email: string
    origin: string
    framework: string
    pending: number
    error: boolean
    area: string
    budget?: Budget
    stale: boolean
    notice?: Notice
    blocked: Blocked[]
    warnings: Warning[]
    skills: string[]
    plugins: string[]
    drafts: Record<string, string>
    failed: string
  }>({
    governed: platform.rad ? false : import.meta.env.VITE_RAD_GOVERNANCE === "true",
    name: "",
    email: "",
    origin: "",
    framework: "",
    pending: 0,
    error: false,
    area: "",
    stale: false,
    blocked: [],
    warnings: [],
    skills: [],
    plugins: [],
    drafts: {},
    failed: "",
  })

  const refresh = async () => {
    if (platform.rad) {
      const data = await platform.rad.status()
      setState({
        governed: data.governed,
        name: data.name ?? "",
        email: data.email ?? "",
        origin: data.radOrigin ?? "",
        framework: data.framework ?? "",
        pending: data.pending,
        error: data.error,
      })

      return
    }

    const response = await fetch("/api/experimental/rad/me")

    if (response.status === 401) {
      location.reload()

      return
    }

    if (!response.ok) {
      setState("error", true)

      return
    }

    const data = await response.json()
    setState({
      name: data.user.name,
      email: data.user.email ?? "",
      origin: data.radOrigin,
      framework: data.framework ?? "",
      pending: data.pending ?? 0,
      error: false,
      area: data.workspace?.area?.name ?? "",
      budget: data.workspace?.budget,
      stale: data.workspace?.failed === true,
      notice: data.workspace?.notice,
      blocked: data.workspace?.blocked ?? [],
      warnings: data.workspace?.warnings ?? [],
      skills: data.workspace?.skills ?? [],
      plugins: data.workspace?.plugins ?? [],
    })
  }

  onMount(() => {
    if (!platform.rad && import.meta.env.VITE_RAD_GOVERNANCE !== "true") return
    void refresh().catch(() => setState("error", true))
    const timer = setInterval(() => void refresh().catch(() => setState("error", true)), 30000)
    onCleanup(() => clearInterval(timer))
  })

  return {
    state,
    refresh,
    setState,
    history: () => platform.openExternal(state.origin + "/mi-actividad"),
    logout: async () => {
      if (platform.rad) return platform.rad.logout()
      const response = await fetch("/api/experimental/rad/logout", { method: "POST" })

      if (response.ok) location.replace("/")
      else setState("error", true)
    },
  }
}

export function RadAccount() {
  // On the desktop this corner holds the window controls; Settings → RAD session covers the account there.
  if (usePlatform().platform === "desktop") return null
  const language = useLanguage()
  const account = createRadAccount()
  const { state, setState, refresh } = account

  // `/me` is read again afterwards: the gateway re-reads the workspace before it answers.
  const send = async (failed: string, endpoint: string, action: Action) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(action),
    })

    setState("failed", response.ok ? "" : failed)
    await refresh()
  }

  const accept = (version: number) =>
    void send("notice", "/api/experimental/rad/notice", { version }).catch(() => setState("failed", "notice"))

  const review = (session: string) =>
    void send(session, `/api/experimental/rad/sessions/${encodeURIComponent(session)}/review`, {
      message: state.drafts[session] ?? "",
    }).catch(() => setState("failed", session))

  const usd = (value: number) =>
    new Intl.NumberFormat(language.intl(), { style: "currency", currency: "USD" }).format(value)

  const date = (value: string) => new Date(value).toLocaleString(language.intl())

  const list = (values: string[]) => new Intl.ListFormat(language.intl()).format(values)

  return (
    <Show when={state.name}>
      <Show when={state.notice?.accepted === false ? state.notice : undefined}>
        {(notice) => (
          <section
            role="alertdialog"
            aria-labelledby="rad-notice-title"
            class="fixed inset-x-3 top-12 z-50 mx-auto flex max-w-xl flex-col gap-3 rounded-lg border border-border-base bg-background-base p-4 text-12-regular shadow-lg"
          >
            <h2 id="rad-notice-title" class="text-14-medium">
              {language.t("rad.notice.title")}
            </h2>
            <p class="max-h-64 overflow-y-auto whitespace-pre-wrap" data-scrollable>
              {notice().text}
            </p>
            <p>{language.t("rad.notice.models")}</p>
            <Show when={state.failed === "notice"}>
              <span role="alert">{language.t("rad.notice.failed")}</span>
            </Show>
            <Button variant="contrast" class="self-end" onClick={() => accept(notice().version)}>
              {language.t("rad.notice.accept")}
            </Button>
          </section>
        )}
      </Show>
      <details class="fixed right-3 top-2 z-50 rounded-lg border border-border-base bg-background-base p-2 text-12-regular shadow-lg">
        <summary class="cursor-pointer">RAD · {state.name}</summary>
        <div class="flex max-h-[80vh] max-w-xs flex-col gap-2 overflow-y-auto p-2" data-scrollable>
          <Show when={state.area}>
            <span>{language.t("rad.area", { area: state.area })}</span>
          </Show>
          <Show when={state.budget}>
            {(budget) => (
              <div class="flex flex-col gap-1">
                <span>
                  {language.t("rad.budget", { spent: usd(budget().spentUsd), limit: usd(budget().limitUsd) })}
                </span>
                <meter min={0} max={budget().limitUsd} value={budget().spentUsd} />
                <Show when={budget().spentUsd >= budget().limitUsd}>
                  <span role="alert">
                    {language.t("rad.budgetExhausted", {
                      date: new Date(budget().resetsAt).toLocaleDateString(language.intl()),
                    })}
                  </span>
                </Show>
              </div>
            )}
          </Show>
          <Show when={state.skills.length > 0}>
            <span>{language.t("rad.skills", { skills: list(state.skills) })}</span>
          </Show>
          <Show when={state.plugins.length > 0}>
            <span>{language.t("rad.plugins", { plugins: list(state.plugins) })}</span>
          </Show>
          <Show when={state.blocked.length > 0}>
            <section class="flex flex-col gap-2">
              <h3 class="text-12-medium">{language.t("rad.blocked.title")}</h3>
              <For each={state.blocked}>
                {(item) => (
                  <div class="flex flex-col gap-1 rounded-md border border-border-base p-2">
                    <span>{item.policy || language.t("rad.blocked.policy")}</span>
                    <time dateTime={item.at}>{date(item.at)}</time>
                    <code class="truncate">{item.session}</code>
                    <Show when={!item.reviewRequested} fallback={<span>{language.t("rad.review.requested")}</span>}>
                      <input
                        class="rounded-md border border-border-base bg-transparent px-2 py-1"
                        maxLength={500}
                        placeholder={language.t("rad.review.message")}
                        aria-label={language.t("rad.review.message")}
                        value={state.drafts[item.session] ?? ""}
                        onInput={(event) => setState("drafts", item.session, event.currentTarget.value)}
                      />
                      <Show when={state.failed === item.session}>
                        <span role="alert">{language.t("rad.review.failed")}</span>
                      </Show>
                      <Button variant="neutral" size="small" class="self-start" onClick={() => review(item.session)}>
                        {language.t("rad.review.request")}
                      </Button>
                    </Show>
                  </div>
                )}
              </For>
            </section>
          </Show>
          <Show when={state.warnings.length > 0}>
            <section class="flex flex-col gap-1">
              <h3 class="text-12-medium">{language.t("rad.warnings.title")}</h3>
              <For each={state.warnings}>
                {(item) => (
                  <div class="flex flex-col">
                    <span>{item.policy}</span>
                    <time dateTime={item.at}>{date(item.at)}</time>
                  </div>
                )}
              </For>
            </section>
          </Show>
          <a
            href={state.origin + "/mi-actividad"}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => {
              event.preventDefault()
              account.history()
            }}
          >
            {language.t("rad.history")}
          </a>
          <Show when={state.pending > 0}>
            <span>{language.t("rad.syncPending")}</span>
          </Show>
          <Show when={state.stale}>
            <span role="alert">{language.t("rad.workspaceStale")}</span>
          </Show>
          <Show when={state.error}>
            <span role="alert">{language.t("rad.unavailable")}</span>
          </Show>
          <button onClick={() => void account.logout()}>{language.t("rad.logout")}</button>
        </div>
      </details>
    </Show>
  )
}
