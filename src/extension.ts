/**
 * omp-lane extension — enforces a model lane for the whole session.
 *
 * Where the CLI half writes static config, this half works at request time:
 * `before_provider_request` merges the active lane's routing policy into every
 * OpenRouter request body, so the guarantee covers whatever model is selected —
 * including models the catalog gained after the last refresh. A request that
 * cannot satisfy the policy fails at the router instead of quietly downgrading.
 *
 * Lane resolution, highest precedence first:
 *   1. --lane <lane> CLI flag
 *   2. /lane <lane> in-session
 *   3. OMP_LANE env var
 *   4. <cwd>/.omp/lane   (per-project pin)
 *   5. ~/.omp/lane       (global default)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  type Lane,
  type LaneData,
  type LaneSpec,
  type Size,
  LANES,
  LOCAL_PROVIDERS,
  applyPolicy,
  fetchLanes,
  isLane,
  isSize,
  isStale,
  pickBySize,
  readCache,
  writeCache,
} from "./lanes.ts";

const GLOBAL_PIN = join(homedir(), ".omp/lane");
const PROJECT_PIN = ".omp/lane";

interface State {
  lane?: Lane;
  size: Size;
  data?: LaneData;
  /** Set once a mismatch has been reported, so the warning is not repeated every turn. */
  warned?: string;
}

function readPin(path: string): Lane | undefined {
  if (!existsSync(path)) return undefined;
  const value = readFileSync(path, "utf8").trim();
  return isLane(value) ? value : undefined;
}

function resolveLane(pi: ExtensionAPI, cwd: string): Lane | undefined {
  const flag = pi.getFlag("lane");
  if (typeof flag === "string" && isLane(flag)) return flag;
  const env = process.env.OMP_LANE;
  if (isLane(env)) return env;
  return readPin(join(cwd, PROJECT_PIN)) ?? readPin(GLOBAL_PIN);
}

export default function ompLane(pi: ExtensionAPI) {
  const state: State = { size: "medium" };

  pi.setLabel("Model lanes");
  pi.registerFlag("lane", { description: `Model lane to enforce (${LANES.join(" | ")})`, type: "string" });

  const specOf = (lane: Lane): LaneSpec | undefined => state.data?.lanes.find((l) => l.lane === lane);

  /** Cached lane data, refetched when missing or stale. Never throws. */
  async function ensureData(ctx: ExtensionContext, force = false): Promise<LaneData | undefined> {
    if (!force && state.data) return state.data;
    const cached = readCache();
    if (!force && cached && !isStale(cached)) {
      state.data = cached;
      return cached;
    }
    try {
      const fresh = await fetchLanes(cached?.opts);
      writeCache(fresh);
      state.data = fresh;
    } catch (error) {
      state.data = cached;
      if (!cached) ctx.ui.notify(`omp-lane: could not load lane data (${String(error)})`, "warning");
    }
    return state.data;
  }

  /** Switch the session onto the lane's model for a size tier. */
  async function selectModel(ctx: ExtensionContext, lane: Lane, size: Size): Promise<boolean> {
    const spec = specOf(lane);
    const pick = spec ? pickBySize(spec, size) : undefined;
    if (!pick) {
      ctx.ui.notify(`omp-lane: lane ${lane} has no ${size} model`, "warning");
      return false;
    }
    const model = ctx.models.resolve(`openrouter/${pick.id}`);
    if (!model) {
      ctx.ui.notify(`omp-lane: openrouter/${pick.id} is not available this session`, "warning");
      return false;
    }
    const ok = await pi.setModel(model);
    if (ok) {
      const price = pick.cost.input === 0 ? "$0" : `$${pick.cost.input}/$${pick.cost.output} per Mtok`;
      ctx.ui.notify(`lane ${lane} · ${size} · ${pick.id} (${price})`, "info");
    }
    return ok;
  }

  pi.on("session_start", async (_event, ctx) => {
    state.lane = resolveLane(pi, ctx.cwd);
    if (!state.lane) return;
    const spec = (await ensureData(ctx))?.lanes.find((l) => l.lane === state.lane);
    // An explicitly chosen OpenRouter (or local) model already carries the lane's
    // policy, so it is kept; only a model the lane cannot cover is replaced.
    const model = ctx.models.current();
    const eligible = model && (model.provider === "openrouter" || LOCAL_PROVIDERS.includes(model.provider));
    if (eligible) {
      ctx.ui.notify(`lane ${state.lane} · ${model.id} · policy ${JSON.stringify(spec?.policy ?? {})}`, "info");
      return;
    }
    await selectModel(ctx, state.lane, state.size);
  });

  /**
   * A lane only means something if the request can carry its policy. OpenRouter
   * can; a local engine needs no policy because nothing leaves the machine;
   * anything else would silently escape the lane, so the session is pulled back.
   */
  pi.on("turn_start", async (_event, ctx) => {
    if (!state.lane) return;
    const model = ctx.models.current();
    if (!model) return;
    if (model.provider === "openrouter" || LOCAL_PROVIDERS.includes(model.provider)) return;
    if (state.warned !== model.provider) {
      state.warned = model.provider;
      ctx.ui.notify(`omp-lane: ${model.provider} cannot honor lane ${state.lane}; switching back`, "warning");
    }
    await selectModel(ctx, state.lane, state.size);
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (!state.lane) return;
    const payload = event.payload;
    if (payload === null || typeof payload !== "object") return;
    const model = ctx.models.current();
    if (model?.provider !== "openrouter") return;
    const spec = specOf(state.lane);
    if (!spec) return;
    const next = { ...(payload as Record<string, unknown>) };
    applyPolicy(next, spec.policy);
    return next;
  });

  pi.registerCommand("lane", {
    description: "Show or switch the enforced model lane (free | free-zdr | zdr [small|medium|large])",
    getArgumentCompletions: (partial: string) => {
      const options = [...LANES, "off", "refresh", "list", "pin", "small", "medium", "large"];
      return options
        .filter((o) => o.startsWith(partial.trim()))
        .map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      const words = args.trim().split(/\s+/).filter(Boolean);
      const data = await ensureData(ctx, words[0] === "refresh");

      if (words[0] === "refresh") {
        const counts = (data?.lanes ?? []).map((l) => `${l.lane}=${l.models.length}`).join(" ");
        ctx.ui.notify(`omp-lane: refreshed (${counts})`, "info");
        if (state.lane) await selectModel(ctx, state.lane, state.size);
        return;
      }

      if (words[0] === "off") {
        state.lane = undefined;
        ctx.ui.notify("omp-lane: lane disabled for this session", "info");
        return;
      }

      if (words[0] === "pin") {
        const lane = isLane(words[1]) ? words[1] : state.lane;
        if (!lane) {
          ctx.ui.notify(`omp-lane: pin needs a lane (${LANES.join(" | ")})`, "warning");
          return;
        }
        const target = join(ctx.cwd, PROJECT_PIN);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, `${lane}\n`);
        ctx.ui.notify(`omp-lane: pinned lane ${lane} for ${ctx.cwd}`, "info");
        return;
      }

      if (words[0] === "list") {
        const lanes = isLane(words[1]) ? [words[1]] : LANES;
        const lines: string[] = [];
        for (const lane of lanes) {
          const spec = specOf(lane);
          lines.push(`${lane}: ${spec?.blurb ?? "no data"}`);
          for (const m of spec?.models ?? []) {
            const price = m.cost.input === 0 ? "$0" : `$${m.cost.input}/$${m.cost.output}`;
            lines.push(`  ${m.size.padEnd(6)} ${m.id}  ${Math.round(m.contextWindow / 1024)}K  ${price}`);
          }
        }
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      const lane = words.find(isLane);
      const size = words.find(isSize);
      if (!lane && !size) {
        const spec = state.lane ? specOf(state.lane) : undefined;
        const current = ctx.models.current();
        ctx.ui.notify(
          state.lane
            ? `lane ${state.lane} · ${state.size} · model ${current?.id ?? "?"}\n` +
                `policy ${JSON.stringify(spec?.policy ?? {})}\n` +
                `data ${data?.generatedAt ?? "none"}`
            : `no lane active. usage: /lane <${LANES.join("|")}> [small|medium|large] | off | list | pin | refresh`,
          "info",
        );
        return;
      }

      if (lane) state.lane = lane;
      if (size) state.size = size;
      if (!state.lane) return;
      state.warned = undefined;
      await selectModel(ctx, state.lane, state.size);
    },
  });
}
