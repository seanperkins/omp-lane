/**
 * Lane definitions and live OpenRouter data.
 *
 * A lane is a routing policy plus the set of models that can satisfy it. The
 * policy is sent to OpenRouter as provider-routing preferences, so the guarantee
 * is enforced by the router — a request that cannot satisfy it fails instead of
 * silently downgrading.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const OR_BASE = "https://openrouter.ai/api/v1";
export const CACHE_PATH = join(homedir(), ".omp/cache/omp-lane.json");
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export type Lane = "free" | "free-zdr" | "zdr";
export const LANES: Lane[] = ["free", "free-zdr", "zdr"];

export type Size = "small" | "medium" | "large";
export const SIZES: Size[] = ["small", "medium", "large"];
const SIZE_RANK: Record<Size, number> = { small: 0, medium: 1, large: 2 };

/** Local engines are free and never send a prompt off the machine. */
export const LOCAL_PROVIDERS = ["lm-studio", "llama.cpp", "ollama"];

/** Providers that can satisfy neither a $0 nor a ZDR guarantee. */
export const NON_LANE_PROVIDERS = [
  "anthropic",
  "openai",
  "openai-codex",
  "google",
  "google-antigravity",
  "github-copilot",
  "cursor",
  "deepseek",
  "nous-portal",
  "groq",
  "mistral",
  "xai",
];

/** Curated capability tiers, best first; used for sizing and role ranking. */
const QUALITY_TIERS: RegExp[] = [
  /glm-5|glm-4\.7|kimi-k2|deepseek-v4|nemotron-3-ultra|qwen3-coder-next/i,
  /qwen3-coder|gpt-oss-120b|nemotron-3-super|qwen3\.6|minimax|step-3\.5|glm-4\.5/i,
  /nemotron-3\.5-lightning|gemini-[23]\.\d-flash|gemma-4|ling-3\.0|laguna|solar-pro/i,
];

export interface LaneModel {
  id: string;
  name: string;
  contextWindow: number;
  reasoning: boolean;
  vision: boolean;
  cost: { input: number; output: number };
  size: Size;
  endpointProvider?: string;
  score: number;
}

export interface LaneSpec {
  lane: Lane;
  /** Sent as the `provider` field of the OpenRouter request body. */
  policy: Record<string, unknown>;
  blurb: string;
  models: LaneModel[];
}

export interface LaneData {
  generatedAt: string;
  opts: LaneOpts;
  lanes: LaneSpec[];
}

export interface LaneOpts {
  maxPrompt: number;
  maxCompletion: number;
  limit: number;
}

export const DEFAULT_OPTS: LaneOpts = { maxPrompt: 0.15, maxCompletion: 0.7, limit: 24 };

function tier(id: string): number {
  for (let i = 0; i < QUALITY_TIERS.length; i++) if (QUALITY_TIERS[i]!.test(id)) return i;
  return QUALITY_TIERS.length;
}

/** Higher is better: capability tier dominates, context length breaks ties. */
function scoreOf(id: string, contextWindow: number): number {
  return (QUALITY_TIERS.length - tier(id)) * 1_000_000 + Math.min(contextWindow, 1_048_576) / 1024;
}

/** Total (not active) parameters parsed out of a model id, in billions. */
function paramsBillions(id: string): number | undefined {
  const t = id.match(/(\d+(?:\.\d+)?)\s*t\b/i);
  if (t) return Number(t[1]) * 1000;
  const b = id.match(/(\d+(?:\.\d+)?)b(?![a-z])/i);
  return b ? Number(b[1]) : undefined;
}

/**
 * Size tier from two independent signals — parsed parameter count and the
 * curated capability tier — taking whichever says "more capable".
 */
function sizeOf(id: string, contextWindow: number): Size {
  const params = paramsBillions(id);
  const byParams: Size | undefined =
    params === undefined ? undefined : params >= 100 ? "large" : params >= 20 ? "medium" : "small";
  const byQuality: Size | undefined = ([, "large", "medium", "small"] as (Size | undefined)[])[tier(id) + 1];
  const candidates = [byParams, byQuality].filter((s): s is Size => s !== undefined);
  if (candidates.length === 0) return contextWindow >= 500_000 ? "medium" : "small";
  return candidates.reduce((a, b) => (SIZE_RANK[a] >= SIZE_RANK[b] ? a : b));
}

/* ------------------------------------------------------------- OpenRouter API */

interface ApiModel {
  id: string;
  name: string;
  context_length: number;
  pricing: { prompt: string; completion: string };
  supported_parameters?: string[];
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
}

interface ApiEndpoint {
  model_id: string;
  model_name: string;
  provider_name: string;
  context_length: number;
  pricing: { prompt: string; completion: string };
  supported_parameters?: string[];
}

const perMillion = (raw: string): number => Math.round(Number(raw) * 1_000_000 * 1e4) / 1e4;

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${OR_BASE}${path}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`GET ${path} -> HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** Tool-capable text model with usable context; anything else cannot host a coding session. */
function usableModel(m: ApiModel): boolean {
  const params = m.supported_parameters ?? [];
  const inputs = m.architecture?.input_modalities ?? ["text"];
  const outputs = m.architecture?.output_modalities ?? ["text"];
  return params.includes("tools") && inputs.includes("text") && outputs.includes("text") && m.context_length >= 32_768;
}

export async function fetchLanes(opts: LaneOpts = DEFAULT_OPTS): Promise<LaneData> {
  const [models, zdr] = await Promise.all([
    getJson<{ data: ApiModel[] }>("/models"),
    getJson<{ data: ApiEndpoint[] }>("/endpoints/zdr"),
  ]);

  const byId = new Map(models.data.map((m) => [m.id, m]));

  /** Cheapest tool-capable ZDR endpoint per model id. */
  const zdrCheapest = new Map<string, ApiEndpoint>();
  for (const e of zdr.data) {
    if (!(e.supported_parameters ?? []).includes("tools") || e.context_length < 100_000) continue;
    const prev = zdrCheapest.get(e.model_id);
    if (!prev || perMillion(e.pricing.prompt) < perMillion(prev.pricing.prompt)) zdrCheapest.set(e.model_id, e);
  }

  const toLaneModel = (id: string, cost: { input: number; output: number }, e?: ApiEndpoint): LaneModel => {
    const m = byId.get(id);
    const contextWindow = m?.context_length ?? e?.context_length ?? 131_072;
    return {
      id,
      name: m?.name ?? e?.model_name ?? id,
      contextWindow,
      reasoning: (m?.supported_parameters ?? e?.supported_parameters ?? []).includes("reasoning"),
      vision: (m?.architecture?.input_modalities ?? []).includes("image"),
      cost,
      size: sizeOf(id, contextWindow),
      endpointProvider: e?.provider_name,
      score: scoreOf(id, contextWindow),
    };
  };

  const trim = (list: LaneModel[]) => list.sort((a, b) => b.score - a.score).slice(0, opts.limit);

  /**
   * /models keeps advertising retired `:free` variants whose endpoints are all
   * gone (requests then fail with "unavailable for free"), so each free candidate
   * is confirmed against its own endpoints feed.
   */
  const freeCandidates = models.data.filter(
    (m) => usableModel(m) && perMillion(m.pricing.prompt) === 0 && perMillion(m.pricing.completion) === 0,
  );
  const probed = await Promise.all(
    freeCandidates.map(async (m) => {
      try {
        const res = await fetch(`${OR_BASE}/models/${m.id}/endpoints`, { headers: { accept: "application/json" } });
        if (!res.ok) return null;
        const body = (await res.json()) as { data?: { endpoints?: ApiEndpoint[] } };
        const live = (body.data?.endpoints ?? []).filter((e) => perMillion(e.pricing.prompt) === 0);
        return live.length > 0 ? toLaneModel(m.id, { input: 0, output: 0 }, live[0]) : null;
      } catch {
        return null;
      }
    }),
  );
  const free = trim(probed.filter((m): m is LaneModel => m !== null));

  const freeZdr = trim(
    [...zdrCheapest.values()]
      .filter((e) => perMillion(e.pricing.prompt) === 0 && perMillion(e.pricing.completion) === 0)
      .filter((e) => !byId.has(e.model_id) || usableModel(byId.get(e.model_id)!))
      .map((e) => toLaneModel(e.model_id, { input: 0, output: 0 }, e)),
  );

  const cheapZdr = trim(
    [...zdrCheapest.values()]
      .filter((e) => {
        const p = perMillion(e.pricing.prompt);
        return p > 0 && p <= opts.maxPrompt && perMillion(e.pricing.completion) <= opts.maxCompletion;
      })
      .filter((e) => !byId.has(e.model_id) || usableModel(byId.get(e.model_id)!))
      .map((e) =>
        toLaneModel(e.model_id, { input: perMillion(e.pricing.prompt), output: perMillion(e.pricing.completion) }, e),
      ),
  );

  // The zdr lane routes free-first: every free-zdr model is ZDR too, just $0.
  const freeZdrIds = new Set(freeZdr.map((m) => m.id));
  const zdrModels = [...freeZdr, ...cheapZdr.filter((m) => !freeZdrIds.has(m.id))];

  const zeroPrice = { prompt: 0, completion: 0 };
  return {
    generatedAt: new Date().toISOString(),
    opts,
    lanes: [
      {
        lane: "free",
        policy: { allow_fallbacks: true, max_price: zeroPrice },
        blurb: "$0 enforced. Prompts may be logged or trained on — non-sensitive work only.",
        models: free,
      },
      {
        lane: "free-zdr",
        policy: { allow_fallbacks: true, zdr: true, data_collection: "deny", max_price: zeroPrice },
        blurb: "$0 and zero data retention, both enforced by OpenRouter routing.",
        models: freeZdr,
      },
      {
        // No max_price: a hard cap turns a busy cheap endpoint into a failed request.
        // Membership already bounds cost and sort:price keeps routing at the floor.
        lane: "zdr",
        policy: { allow_fallbacks: true, zdr: true, data_collection: "deny", sort: "price" },
        blurb: "Zero data retention enforced, free-first, then the cheapest ZDR endpoints.",
        models: zdrModels,
      },
    ],
  };
}

/* ------------------------------------------------------------------- caching */

export function readCache(): LaneData | undefined {
  if (!existsSync(CACHE_PATH)) return undefined;
  try {
    return JSON.parse(readFileSync(CACHE_PATH, "utf8")) as LaneData;
  } catch {
    return undefined;
  }
}

export function writeCache(data: LaneData): void {
  mkdirSync(dirname(CACHE_PATH), { recursive: true });
  writeFileSync(CACHE_PATH, `${JSON.stringify(data, null, 2)}\n`);
}

export function isStale(data: LaneData | undefined): boolean {
  if (!data) return true;
  return Date.now() - new Date(data.generatedAt).getTime() > CACHE_TTL_MS;
}

/** Cached lanes, refetched only when missing or older than the TTL. */
export async function loadLanes(opts?: LaneOpts): Promise<LaneData> {
  const cached = readCache();
  if (cached && !isStale(cached) && !opts) return cached;
  const fresh = await fetchLanes(opts ?? cached?.opts ?? DEFAULT_OPTS);
  writeCache(fresh);
  return fresh;
}

/* ------------------------------------------------------------------ selection */

/** Best member of a size tier, falling back to the nearest populated tier. */
export function pickBySize(spec: LaneSpec, want: Size): LaneModel | undefined {
  const exact = spec.models.filter((m) => m.size === want);
  if (exact.length > 0) return exact[0];
  const order: Size[] =
    want === "large" ? ["medium", "small"] : want === "medium" ? ["large", "small"] : ["medium", "large"];
  for (const alt of order) {
    const hit = spec.models.filter((m) => m.size === alt);
    if (hit.length > 0) return hit[0];
  }
  return spec.models[0];
}

export function isLane(value: string | undefined): value is Lane {
  return value !== undefined && (LANES as string[]).includes(value);
}

export function isSize(value: string | undefined): value is Size {
  return value !== undefined && (SIZES as string[]).includes(value);
}

/**
 * Merge a lane policy into an OpenRouter request body's `provider` field.
 * Lane keys win over whatever the transport already put there, and a caller's
 * unrelated preferences (an explicit `order`, say) are preserved.
 */
export function applyPolicy(payload: Record<string, unknown>, policy: Record<string, unknown>): void {
  const existing = payload.provider;
  const base = existing !== null && typeof existing === "object" ? (existing as Record<string, unknown>) : {};
  payload.provider = { ...base, ...policy };
}
