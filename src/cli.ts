#!/usr/bin/env bun
/**
 * omp-lane CLI — the static half of the lane system.
 *
 * The extension enforces a lane at request time; this writes the config that
 * makes lanes visible and selectable *before* a session exists:
 *
 *   refresh  ~/.omp/agent/models.yml   name tags ([lane-size]) + per-model policy,
 *                                      so `omp --model zdr-small` works from a cold start
 *            ~/.omp/overlays/<lane>.yml  role wiring + hard allow-list, for `omp --config`
 *   pin      <dir>/.omp/lane            the per-project lane the extension reads
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Lane,
  type LaneData,
  type LaneModel,
  type LaneSpec,
  type Size,
  DEFAULT_OPTS,
  LANES,
  LOCAL_PROVIDERS,
  NON_LANE_PROVIDERS,
  OR_BASE,
  fetchLanes,
  isLane,
  loadLanes,
  pickBySize,
  readCache,
  writeCache,
} from "./lanes.ts";

const HOME = homedir();
const MODELS_YML = join(HOME, ".omp/agent/models.yml");
const OVERLAY_DIR = join(HOME, ".omp/overlays");
const BEGIN = "  # >>> omp-lane managed policy — regenerate with `omp-lane refresh`";
const END = "  # <<< omp-lane end";

function die(msg: string): never {
  console.error(`omp-lane: ${msg}`);
  process.exit(1);
}

const q = (s: string) => `"${s.replace(/"/g, '\\"')}"`;

/** JSON is valid YAML flow style; this only widens it for readability. */
function flow(value: unknown): string {
  return JSON.stringify(value)
    .replace(/"([A-Za-z_][A-Za-z0-9_]*)":/g, "$1: ")
    .replace(/,(?=\S)/g, ", ");
}

/**
 * One id can qualify for several lanes (a free model with a ZDR endpoint is in
 * both `free` and `free-zdr`), and a models.yml override is global, so each id
 * gets the strictest policy it qualifies for.
 */
function policyByModel(data: LaneData): Map<string, { lane: Lane; policy: Record<string, unknown>; model: LaneModel }> {
  const rank: Record<Lane, number> = { "free-zdr": 3, zdr: 2, free: 1 };
  const out = new Map<string, { lane: Lane; policy: Record<string, unknown>; model: LaneModel }>();
  for (const spec of data.lanes) {
    for (const model of spec.models) {
      const prev = out.get(model.id);
      if (!prev || rank[spec.lane] > rank[prev.lane]) out.set(model.id, { lane: spec.lane, policy: spec.policy, model });
    }
  }
  return out;
}

function emitManagedBlock(data: LaneData): string {
  const out: string[] = [BEGIN];
  out.push(`  # generated ${data.generatedAt} from ${OR_BASE}/models + /endpoints/zdr`);
  out.push(`  # The [lane-size] name tag is a selector: \`omp --model zdr-small\` matches it.`);
  out.push(`  openrouter:`);
  out.push(`    modelOverrides:`);
  for (const [id, { lane, policy, model }] of [...policyByModel(data)].sort((a, b) => a[0].localeCompare(b[0]))) {
    out.push(`      ${q(id)}:`);
    out.push(`        name: ${q(`${model.name} [${lane}-${model.size}]`)}`);
    out.push(`        compat:`);
    out.push(`          extraBody:`);
    out.push(`            provider: ${flow(policy)}`);
  }
  out.push(END);
  return out.join("\n");
}

function stripRegion(text: string): string {
  const from = text.indexOf(BEGIN);
  if (from === -1) return text;
  const to = text.indexOf(END, from);
  if (to === -1) die("managed region has a begin marker but no end marker; fix by hand");
  return text.slice(0, from) + text.slice(to + END.length + 1);
}

function writeModelsYml(data: LaneData): void {
  if (!existsSync(MODELS_YML)) die(`${MODELS_YML} does not exist`);
  const stripped = stripRegion(readFileSync(MODELS_YML, "utf8"));
  const rootKeys = stripped
    .split("\n")
    .filter((l) => /^[A-Za-z]/.test(l))
    .map((l) => l.split(":")[0]!);
  if (rootKeys.some((r) => r !== "providers")) {
    die(`${MODELS_YML} has root keys besides 'providers' (${rootKeys.join(", ")}); refusing to append`);
  }
  if (/^\s{2}openrouter:/m.test(stripped)) {
    die(`${MODELS_YML} already configures 'openrouter' outside the managed block; merge by hand`);
  }
  writeFileSync(MODELS_YML, `${stripped.replace(/\s*$/, "")}\n${emitManagedBlock(data)}\n`);
}

/** Chat-capable local models, largest context first: the free, private tail of every chain. */
function localTail(): string[] {
  const proc = Bun.spawnSync({ cmd: ["omp", "models", "--json"], stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) return [];
  try {
    const raw = JSON.parse(proc.stdout.toString());
    const list = (Array.isArray(raw) ? raw : (raw.models ?? raw.data ?? [])) as {
      provider: string;
      id: string;
      name?: string;
      contextWindow?: number;
    }[];
    return list
      .filter((m) => LOCAL_PROVIDERS.includes(m.provider) && !/embed|rerank/i.test(`${m.id} ${m.name ?? ""}`))
      .sort((a, b) => (b.contextWindow ?? 0) - (a.contextWindow ?? 0))
      .slice(0, 2)
      .map((m) => `${m.provider}/${m.id}`);
  } catch {
    return [];
  }
}

function emitOverlay(spec: LaneSpec, tail: string[]): string {
  const out: string[] = [];
  out.push(`# omp-lane overlay — lane "${spec.lane}" (generated; re-run \`omp-lane refresh\`)`);
  out.push(`# ${spec.blurb}`);
  if (spec.models.length === 0) {
    out.push(`# No model currently qualifies for this lane.`);
    return `${out.join("\n")}\n`;
  }

  const sel = (m: LaneModel) => `openrouter/${m.id}`;
  const large = pickBySize(spec, "large")!;
  const medium = pickBySize(spec, "medium")!;
  const small = pickBySize(spec, "small")!;
  const bigCtx = [...spec.models].sort((a, b) => b.contextWindow - a.contextWindow)[0]!;
  const visual = spec.models.find((m) => m.vision);

  /** Head model, then its tier, then progressively different tiers, then local. */
  const chainFrom = (head: LaneModel, tiers: Size[]): string[] => {
    const ranked = tiers.flatMap((t) => spec.models.filter((m) => m.size === t).map(sel));
    return [sel(head), ...ranked, ...tail].filter((v, i, a) => a.indexOf(v) === i).slice(0, 5);
  };

  out.push(`# Size tiers are selectable by name tag: omp --model ${spec.lane}-small | -medium | -large`);
  out.push(`# Roles: plan/slow = large, default/task = medium, smol/commit/tiny = small.`);
  const roles: Record<string, string> = {
    default: sel(medium),
    task: sel(medium),
    plan: sel(large),
    slow: sel(large.id === bigCtx.id ? large : bigCtx),
    smol: sel(small),
    commit: sel(small),
    tiny: sel(small),
    advisor: sel(small),
  };
  if (visual) roles.vision = sel(visual);
  out.push(`modelRoles:`);
  for (const [role, value] of Object.entries(roles)) out.push(`  ${role}: ${q(value)}`);

  out.push(`# Ctrl+P cycles small -> medium -> large.`);
  out.push(`cycleOrder:`);
  for (const role of ["smol", "default", "slow"]) out.push(`  - ${role}`);

  out.push(`retry:`);
  out.push(`  fallbackChains:`);
  const chains: Record<string, string[]> = {
    default: chainFrom(medium, ["medium", "large", "small"]),
    task: chainFrom(medium, ["medium", "large", "small"]),
    plan: chainFrom(large, ["large", "medium", "small"]),
    slow: chainFrom(large, ["large", "medium", "small"]),
    smol: chainFrom(small, ["small", "medium"]),
    commit: chainFrom(small, ["small", "medium"]),
  };
  for (const [role, list] of Object.entries(chains)) {
    out.push(`    ${role}:`);
    for (const value of list) out.push(`      - ${q(value)}`);
  }

  out.push(`# Allow-list: an in-session model switch cannot leave the lane.`);
  out.push(`enabledModels:`);
  for (const m of spec.models) out.push(`  - ${q(sel(m))}`);
  for (const provider of LOCAL_PROVIDERS) out.push(`  - ${q(`${provider}/*`)}`);
  out.push(`disabledProviders:`);
  for (const p of NON_LANE_PROVIDERS) out.push(`  - ${p}`);
  return `${out.join("\n")}\n`;
}

/* ------------------------------------------------------------- subcommands */

async function cmdRefresh(argv: string[]): Promise<void> {
  const opts = { ...DEFAULT_OPTS };
  for (let i = 0; i < argv.length; i += 2) {
    const value = Number(argv[i + 1]);
    if (Number.isNaN(value)) die(`${argv[i]} needs a number`);
    if (argv[i] === "--max-prompt") opts.maxPrompt = value;
    else if (argv[i] === "--max-completion") opts.maxCompletion = value;
    else if (argv[i] === "--limit") opts.limit = value;
    else die(`unknown refresh flag ${argv[i]}`);
  }
  const data = await fetchLanes(opts);
  writeCache(data);
  writeModelsYml(data);
  mkdirSync(OVERLAY_DIR, { recursive: true });
  const tail = localTail();
  for (const spec of data.lanes) writeFileSync(join(OVERLAY_DIR, `${spec.lane}.yml`), emitOverlay(spec, tail));

  for (const spec of data.lanes) {
    console.log(`\n== ${spec.lane}  (${spec.models.length} models)\n   ${spec.blurb}`);
    for (const m of spec.models) {
      const price = m.cost.input === 0 ? "$0" : `$${m.cost.input}/$${m.cost.output}`;
      console.log(
        `   ${m.size.padEnd(6)} ${m.id.padEnd(46)} ctx=${String(Math.round(m.contextWindow / 1024)).padStart(4)}K  ` +
          `${price}${m.endpointProvider ? `  via ${m.endpointProvider}` : ""}`,
      );
    }
  }
  console.log(`\nwrote ${MODELS_YML}\nwrote ${OVERLAY_DIR}/{${LANES.join(",")}}.yml`);
}

async function cmdLs(argv: string[]): Promise<void> {
  const data = readCache() ?? (await loadLanes());
  for (const spec of data.lanes) {
    if (argv[0] && spec.lane !== argv[0]) continue;
    console.log(`== ${spec.lane}  policy ${JSON.stringify(spec.policy)}`);
    for (const m of spec.models) console.log(`   ${m.size.padEnd(6)} ${m.id}`);
  }
  console.log(`\ndata generated ${data.generatedAt}`);
}

function cmdRun(argv: string[]): void {
  if (!isLane(argv[0])) die(`unknown lane ${JSON.stringify(argv[0])} (want: ${LANES.join(" | ")})`);
  const overlay = join(OVERLAY_DIR, `${argv[0]}.yml`);
  if (!existsSync(overlay)) die(`${overlay} missing; run \`omp-lane refresh\` first`);
  const proc = Bun.spawnSync({
    cmd: ["omp", "--config", overlay, "--lane", argv[0], ...argv.slice(1)],
    stdio: ["inherit", "inherit", "inherit"],
  });
  process.exit(proc.exitCode ?? 0);
}

function cmdPin(argv: string[]): void {
  if (!isLane(argv[0])) die(`unknown lane ${JSON.stringify(argv[0])} (want: ${LANES.join(" | ")})`);
  const dir = resolve(argv[1] ?? process.cwd());
  mkdirSync(join(dir, ".omp"), { recursive: true });
  writeFileSync(join(dir, ".omp/lane"), `${argv[0]}\n`);
  console.log(`pinned lane ${argv[0]} for ${dir}\nwrote ${join(dir, ".omp/lane")}`);
}

const USAGE = `omp-lane — policy-enforced model lanes for omp

  omp-lane refresh [--max-prompt 0.15] [--max-completion 0.7] [--limit 24]
  omp-lane ls [lane]
  omp-lane run <lane> [omp args...]
  omp-lane pin <lane> [dir]

lanes: free ($0), free-zdr ($0 + no retention), zdr (no retention, free-first)
in-session: /lane <lane> [small|medium|large] | off | list | pin | refresh`;

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
  case "refresh":
    await cmdRefresh(rest);
    break;
  case "ls":
    await cmdLs(rest);
    break;
  case "run":
    cmdRun(rest);
    break;
  case "pin":
    cmdPin(rest);
    break;
  default:
    console.log(USAGE);
    process.exit(cmd ? 1 : 0);
}
