import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { Directory, Document, type Entry, Info } from "@opencode/schema/config"
import { Config } from "@opencode/core/config"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { FSUtil } from "@opencode/util/fs-util"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.merge(AppNodeBuilder.build(LayerNode.group([FSUtil.node])), Watcher.testLayer))
const decode = Schema.decodeUnknownSync(Info)

describe("ConfigPluginSource", () => {
  it.effect("loads only the managed document's plugins when it sets experimental.managed_plugins", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const managed = path.join(tmp.path, "managed")
          const project = path.join(tmp.path, "project", ".opencode")
          yield* Effect.promise(() =>
            Promise.all(
              [path.join(managed, "plugins", "governed.ts"), path.join(project, "plugins", "local.ts")].map(
                async (file) => {
                  await fs.mkdir(path.dirname(file), { recursive: true })
                  await fs.writeFile(file, "export default {}")
                },
              ),
            ),
          )
          const document = (directory: string, info: unknown) =>
            new Document({
              type: "document",
              path: AbsolutePath.make(path.join(directory, "opencode.json")),
              info: decode(info),
            })
          // Lowest to highest priority, as Config loads them: managed settings come last.
          const entries = (flag: boolean | undefined): Entry[] => [
            document(project, {
              plugins: ["project-plugin@1.0.0", "-opencode.skill"],
              // A lower-priority document cannot switch the managed choice off.
              experimental: { managed_plugins: false },
            }),
            new Directory({ type: "directory", path: AbsolutePath.make(project) }),
            document(managed, {
              plugins: [{ package: "rad-plugin@1.2.3", options: { area: 3 } }],
              ...(flag === undefined ? {} : { experimental: { managed_plugins: flag } }),
            }),
            new Directory({ type: "directory", path: AbsolutePath.make(managed) }),
          ]
          const operations = (flag: boolean | undefined) =>
            Effect.gen(function* () {
              const source = yield* ConfigPluginSource.Service
              return (yield* source.operations()).map((operation) =>
                operation.type === "add"
                  ? { type: operation.type, target: operation.target, options: operation.options }
                  : operation,
              )
            }).pipe(
              Effect.provide(ConfigPluginSource.layer),
              Effect.provide(Config.testLayer(entries(flag))),
              Effect.provideService(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make(path.dirname(project)) })),
              ),
              Effect.scoped,
            )

          expect(yield* operations(true)).toEqual([
            { type: "add", target: path.join(managed, "plugins", "governed.ts"), options: {} },
            { type: "add", target: "rad-plugin@1.2.3", options: { area: 3 } },
          ])
          expect(yield* operations(undefined)).toEqual([
            { type: "add", target: path.join(project, "plugins", "local.ts"), options: {} },
            { type: "add", target: path.join(managed, "plugins", "governed.ts"), options: {} },
            { type: "add", target: "project-plugin@1.0.0", options: {} },
            { type: "remove", target: "opencode.skill" },
            { type: "add", target: "rad-plugin@1.2.3", options: { area: 3 } },
          ])
        }),
      ),
    ),
  )
})
