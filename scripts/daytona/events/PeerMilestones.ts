import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as PeerLinks from "../peer/PeerLinks.ts";
import { forkParked } from "../serverActivation.ts";
import * as MilestoneHub from "./MilestoneHub.ts";
import { normalize } from "./normalize.ts";
import { followPeer } from "./peerStream.ts";

const types = ["thread.needs_input", "thread.input_resolved", "thread.run_settled"] as const;

// Only the dedicated Gateway's pinned local forwards. PeerLinks.resolve also
// checks the descriptor identity, link fence, expiry and managed policy.
const eligible = (link: PeerLink) =>
  link.access === "full-access" &&
  link.urls.length === 1 &&
  /^http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/.test(link.urls[0] ?? "");

const generation = (link: PeerLink) => DateTime.formatIso(link.linkedAt) + " " + link.urls[0];

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (process.env.T3_DAYTONA_MILESTONES !== "1") return;
    const peers = yield* PeerLinks.PeerLinks;
    if (peers.disabled !== undefined) return;
    const hub = yield* MilestoneHub.MilestoneHub;
    const active = new Map<EnvironmentId, { key: string; fiber: Fiber.Fiber<void> }>();

    // Check membership for each delivery as well as on reconciliation. A
    // revoked or replaced link must not continue publishing from an old socket.
    const current = (id: EnvironmentId) =>
      Effect.gen(function* () {
        const row = yield* peers.get(id);
        if (Option.isNone(row) || !eligible(row.value)) return undefined;
        if (!DateTime.isGreaterThan(row.value.expiresAt, yield* DateTime.now)) return undefined;
        return generation(row.value);
      });

    const follow = (id: EnvironmentId, key: string, type: string) =>
      Effect.gen(function* () {
        let cursor: string | null = null;
        let delay = 1000;
        while (true) {
          const connect = Effect.gen(function* () {
            if ((yield* current(id)) !== key) return;
            const peer = yield* peers.resolve(id);
            if (!eligible(peer.link) || generation(peer.link) !== key ||
                peer.link.environmentId !== id || peer.url !== peer.link.urls[0]) return;
            yield* Effect.tryPromise((signal) =>
              followPeer(peer.url, peer.token, type, cursor, signal, async (item) => {
                await Effect.runPromise(Effect.gen(function* () {
                  if ((yield* current(id)) !== key) return yield* Effect.fail("link changed");
                  if (item.gap) yield* Effect.logWarning("Peer milestone gap", { id, type });
                  if (item.data !== undefined) {
                    const event = normalize(id, type, item.data);
                    if (event) yield* hub.publish(event);
                  }
                }), { signal });
                cursor = item.cursor;
              }),
            );
          });
          const started = Date.now();
          yield* connect.pipe(Effect.catch(() => Effect.logWarning("Peer milestone stream unavailable", { id, type })));
          if (Date.now() - started > 60_000) delay = 1000;
          yield* Effect.sleep(delay);
          delay = Math.min(delay * 2, 60_000);
        }
      });

    // Reconcile only the local link catalogue. Events arrive on the streams.
    const reconcile = Effect.gen(function* () {
      const wanted = new Map<EnvironmentId, string>();
      for (const { environmentId: id } of yield* peers.names) {
        const key = yield* current(id);
        if (key !== undefined) wanted.set(id, key);
      }
      for (const [id, entry] of active) {
        if (wanted.get(id) !== entry.key) {
          yield* Fiber.interrupt(entry.fiber);
          active.delete(id);
        }
      }
      for (const [id, key] of wanted) {
        if (active.has(id)) continue;
        const fiber = yield* Effect.forEach(types, (type) => follow(id, key, type), {
          concurrency: "unbounded",
          discard: true,
        }).pipe(Effect.forkScoped);
        active.set(id, { key, fiber });
      }
    });
    yield* forkParked(reconcile.pipe(
      Effect.catch(() => Effect.logWarning("Peer milestone link catalogue unavailable")),
      Effect.andThen(Effect.sleep("10 seconds")),
      Effect.forever,
    ));
  }),
);
