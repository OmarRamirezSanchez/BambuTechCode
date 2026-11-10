import { onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"

type Budget = { limitUsd: number; spentUsd: number; resetsAt: string }

export function RadAccount() {
  const language = useLanguage()
  const [state, setState] = createStore<{
    name: string
    origin: string
    error: boolean
    pending: number
    area: string
    budget?: Budget
    stale: boolean
  }>({ name: "", origin: "", error: false, pending: 0, area: "", stale: false })
  const refresh = async () => {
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
      origin: data.radOrigin,
      error: false,
      pending: data.pending ?? 0,
      area: data.workspace?.area?.name ?? "",
      budget: data.workspace?.budget,
      stale: data.workspace?.failed === true,
    })
  }
  onMount(() => {
    if (import.meta.env.VITE_RAD_GOVERNANCE !== "true") return
    void refresh().catch(() => setState("error", true))
    const timer = setInterval(() => void refresh().catch(() => setState("error", true)), 30000)
    onCleanup(() => clearInterval(timer))
  })
  const logout = async () => {
    const response = await fetch("/api/experimental/rad/logout", { method: "POST" })
    if (response.ok) location.replace("/")
    else setState("error", true)
  }
  const usd = (value: number) =>
    new Intl.NumberFormat(language.intl(), { style: "currency", currency: "USD" }).format(value)
  return (
    <Show when={state.name}>
      <details class="fixed right-3 top-2 z-50 rounded-lg border border-border-base bg-background-base p-2 text-12-regular shadow-lg">
        <summary class="cursor-pointer">RAD · {state.name}</summary>
        <div class="flex flex-col gap-2 p-2">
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
          <a href={state.origin + "/mi-actividad"} target="_blank" rel="noreferrer">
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
          <button onClick={() => void logout()}>{language.t("rad.logout")}</button>
        </div>
      </details>
    </Show>
  )
}
