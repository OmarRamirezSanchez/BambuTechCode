import path from "node:path"
import { createRadGateway } from "../src/rad-gateway"
const required = (name: string) => {
  const value = process.env[name]
  if (!value) throw Error(`${name} is required`)
  return value
}
const origin = required("RAD_CODE_ORIGIN")
const gateway = createRadGateway({
  origin,
  radOrigin: required("RAD_WEB_ORIGIN"),
  api: required("RAD_USAGE_API"),
  data: required("RAD_CODE_DATA"),
  assets: path.resolve(import.meta.dir, "../../app/dist"),
  // RAD's public Firebase web config ({"apiKey","authDomain","projectId"}); its Google sign-in is RAD's own.
  firebase: JSON.parse(required("RAD_FIREBASE_CONFIG")),
  vite: process.env.RAD_CODE_VITE,
  ai: process.env.RAD_AI_API,
  refresh: process.env.RAD_CODE_WORKSPACE_REFRESH ? Number(process.env.RAD_CODE_WORKSPACE_REFRESH) : undefined,
})
gateway.server.listen(Number(new URL(origin).port || 443), "127.0.0.1", () =>
  console.log(`BambuTechCode RAD: ${origin}`),
)
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void gateway.close().then(() => process.exit(0)))
