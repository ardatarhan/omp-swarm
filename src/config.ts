import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { getAgentDir, getProjectAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { languageModes } from "./language.ts";

const workerName = /^[a-z][a-z0-9_-]{0,30}$/;
const checkName = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const presetName = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const checkArg = z.string().min(1).max(200).refine(s => !/[\u0000-\u001f\u007f]/.test(s), "no control characters");
const checksSchema = z.record(z.string().regex(checkName), z.array(checkArg).min(1).max(32))
  .refine(c => Object.keys(c).length <= 16, "at most 16 checks");
const cap = z.number().int().min(1).max(12);
const tokenCap = z.number().int().min(1000).max(100_000_000);
const turnCap = z.number().int().min(1).max(1000);
const modelId = z.string().regex(/^[^/\s]+\/\S+$/);
const names = z.array(z.string().regex(/\S/));
const presetMemberSchema = z.object({
  name: z.string().regex(workerName),
  count: cap.optional(),
  readOnly: z.boolean().optional(),
  paths: z.array(z.string().min(1).max(4096).regex(/\S/)).max(128).optional(),
  workspace: z.enum(["shared", "copy"]).optional(),
  maxTokens: tokenCap.optional(),
  maxTurns: turnCap.optional(),
  brief: z.string().min(1).max(500).regex(/\S/).optional(),
}).strict();
const presetSchema = z.object({
  description: z.string().min(1).max(160).regex(/\S/).optional(),
  maxWorkers: cap.optional(),
  maxTokens: tokenCap.optional(),
  maxTurns: turnCap.optional(),
  checks: z.array(z.string().regex(checkName)).max(16).optional(),
  members: z.array(presetMemberSchema).min(1).max(12),
}).strict();
const presetsSchema = z.record(z.string().regex(presetName), presetSchema)
  .refine(p => Object.keys(p).length <= 16, "at most 16 presets");
const roleSchema = z.object({
  model: z.union([modelId, z.array(modelId).min(1)]).optional(),
  spread: z.boolean().optional(),
  thinking: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  tools: names.optional(),
  skills: names.optional(),
  codemode: z.boolean().optional(),
  max: cap.optional(),
  maxTokens: tokenCap.optional(),
  maxTurns: turnCap.optional(),
}).strict();
const configSchema = z.object({
  language: z.enum(languageModes).optional(),
  maxWorkers: cap.optional(),
  maxTokens: tokenCap.optional(),
  maxTurns: turnCap.optional(),
  extraTools: z.array(z.string().regex(/^[\w.-]+$/)).optional(),
  models: z.record(z.string().regex(workerName), roleSchema).optional(),
  compaction: z.object({ model: z.union([modelId, z.array(modelId)]).optional() }).strict().optional(),
  checks: checksSchema.optional(),
  presets: presetsSchema.optional(),
}).strict();

export type RoleConfig = z.infer<typeof roleSchema>;
export type RoleModels = Record<string, RoleConfig>;
export type PresetMember = z.infer<typeof presetMemberSchema>;
export type PresetConfig = z.infer<typeof presetSchema>;
export type ResolvedPreset = {
  name: string;
  description?: string;
  maxWorkers: number;
  maxTokens?: number;
  maxTurns?: number;
  checks: string[];
  members: PresetMember[];
};
export type SwarmFile = z.infer<typeof configSchema>;

export function defaultProfile(): SwarmFile {
  return {
    language: "en",
    maxWorkers: 6,
    models: {
      default: { thinking: "medium" },
      frontend: { thinking: "high" },
      backend: { thinking: "high" },
      reviewer: { tools: ["read", "grep"] },
    },
  };
}
export type SwarmConfig = {
  models: RoleModels;
  extraTools: string[];
  compactionModels: string[];
  /** Even an empty intersection overrides OMP's automatic model selection. */
  compactionConfigured?: true;
  maxWorkers: number;
  maxTokens?: number;
  maxTurns?: number;
  checks: Record<string, string[]>;
  presets: Record<string, PresetConfig>;
  /** Project-only roles must still count toward their original profile pool. */
  profileLimits?: RoleModels;
};

function parseFile(value: unknown, path: string): SwarmFile {
  const result = configSchema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`Invalid ${path}: ${issue.path.join(".") || "/"} ${issue.message}`);
  }
  return result.data;
}

export function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Cannot read ${path}: ${error}`);
  }
}

export function parseConfig(text: string, path: string): SwarmFile {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ${path}`);
  }
  return parseFile(value, path);
}

/** Preserve requested order, including the distinction between absent and explicitly empty. */
export function narrow(ceiling: string[], requested?: string[]): string[] {
  return requested === undefined ? ceiling : [...new Set(requested)].filter(value => ceiling.includes(value));
}

function list(model: RoleConfig["model"]) {
  return typeof model === "string" ? [model] : model;
}

function roleOf(models: RoleModels, name: string): string {
  while (name) {
    if (Object.hasOwn(models, name)) return name;
    const dash = name.lastIndexOf("-");
    if (dash < 0) break;
    name = name.slice(0, dash);
  }
  return "default";
}

/** A new model list resets spread; a role's max belongs only to its own pool. */
function override(base: RoleConfig, role: RoleConfig): RoleConfig {
  const result = { ...base, ...role };
  if (role.model !== undefined && role.spread === undefined) delete result.spread;
  if (role.max === undefined) delete result.max;
  return result;
}

/** Resolve missing fields from successively shorter hyphen prefixes, then default. */
export function roleConfig(models: RoleModels, name: string): RoleConfig {
  const key = roleOf(models, name);
  if (key === "default") return models.default ?? {};
  const dash = key.lastIndexOf("-");
  const base = dash < 0 ? models.default : roleConfig(models, key.slice(0, dash));
  return base ? override(base, models[key]) : models[key];
}

export function minCap(a?: number, b?: number): number | undefined {
  return a !== undefined && b !== undefined ? Math.min(a, b) : a ?? b;
}

function restrict(profile: RoleConfig, project: RoleConfig): RoleConfig {
  const role = override(profile, project);
  if (profile.model !== undefined && project.model !== undefined) {
    const allowed = narrow(list(profile.model)!, list(project.model));
    // [] means denied, never "use the coordinator".
    role.model = typeof project.model === "string" && allowed.length ? project.model : allowed;
  }
  for (const key of ["tools", "skills"] as const) {
    if (profile[key] === undefined && project[key] !== undefined) role[key] = [];
    else if (profile[key] !== undefined) role[key] = narrow(profile[key], project[key]);
  }
  if (profile.codemode !== true) {
    role.codemode = project.codemode === true ? false : profile.codemode;
    if (role.codemode === undefined) delete role.codemode;
  }
  const maxTokens = minCap(profile.maxTokens, project.maxTokens);
  if (maxTokens !== undefined) role.maxTokens = maxTokens;
  else delete role.maxTokens;
  const maxTurns = minCap(profile.maxTurns, project.maxTurns);
  if (maxTurns !== undefined) role.maxTurns = maxTurns;
  else delete role.maxTurns;
  return role;
}

function intersectStrings(ceiling: string[], requested: string[]): string[] {
  const allowed = new Set(requested);
  return [...new Set(ceiling)].filter(value => allowed.has(value));
}

function narrowPreset(name: string, profile: PresetConfig, project: PresetConfig): PresetConfig {
  const members = profile.members
    .filter(member => project.members.some(candidate => candidate.name === member.name))
    .map(member => {
      const local = project.members.find(candidate => candidate.name === member.name)!;
      const narrowed: PresetMember = { ...member };
      if (member.count !== undefined) {
        narrowed.count = minCap(member.count, local.count);
      }
      if (local.readOnly) narrowed.readOnly = true;
      if (member.paths !== undefined && local.paths !== undefined) {
        const paths = intersectStrings(member.paths, local.paths);
        if (!paths.length) throw new Error(`Invalid .omp/swarm.json: preset "${name}" member "${member.name}" paths do not intersect profile`);
        narrowed.paths = paths;
      } else if (member.paths === undefined && local.paths !== undefined) {
        narrowed.paths = [...local.paths];
      }
      if (member.workspace !== undefined) {
        if (local.workspace !== undefined && local.workspace !== member.workspace) {
          throw new Error(`Invalid .omp/swarm.json: preset "${name}" member "${member.name}" cannot change workspace`);
        }
      } else if (local.workspace !== undefined) {
        narrowed.workspace = local.workspace;
      }
      const maxTokens = minCap(member.maxTokens, local.maxTokens);
      if (maxTokens !== undefined) narrowed.maxTokens = maxTokens;
      const maxTurns = minCap(member.maxTurns, local.maxTurns);
      if (maxTurns !== undefined) narrowed.maxTurns = maxTurns;
      if (member.brief === undefined && local.brief !== undefined) narrowed.brief = local.brief;
      return narrowed;
    });
  if (!members.length) {
    throw new Error(`Invalid .omp/swarm.json: preset "${name}" has no members shared with profile preset`);
  }
  const result: PresetConfig = { ...profile, members };
  if (profile.description === undefined && project.description !== undefined) result.description = project.description;
  const maxWorkers = minCap(profile.maxWorkers, project.maxWorkers);
  if (maxWorkers !== undefined) result.maxWorkers = maxWorkers;
  const maxTokens = minCap(profile.maxTokens, project.maxTokens);
  if (maxTokens !== undefined) result.maxTokens = maxTokens;
  const maxTurns = minCap(profile.maxTurns, project.maxTurns);
  if (maxTurns !== undefined) result.maxTurns = maxTurns;
  if (profile.checks !== undefined) {
    const ceiling = [...new Set(profile.checks)];
    result.checks = project.checks === undefined ? ceiling : intersectStrings(ceiling, project.checks);
  }
  return result;
}

function merge(profile: SwarmFile, project: SwarmFile): SwarmConfig {
  if (project.language !== undefined) throw new Error("Set language in the profile swarm.json, not .omp/swarm.json");
  const base = profile.models ?? {};
  const local = project.models ?? {};
  const roles = new Set([...Object.keys(base), ...Object.keys(local)]);
  const models = Object.fromEntries([...roles].map(key => {
    const role = restrict(roleConfig(base, key), roleConfig(local, key));
    // Limits are per named pool, not fields inherited from a shorter prefix.
    const max = Math.min(base[key]?.max ?? Infinity, local[key]?.max ?? Infinity);
    if (Number.isFinite(max)) role.max = max;
    else delete role.max;
    return [key, role];
  }));
  const ceiling = list(profile.compaction?.model);
  const requested = list(project.compaction?.model);
  const checks: Record<string, string[]> = Object.fromEntries(
    Object.entries(profile.checks ?? {}).map(([key, argv]) => [key, [...argv]]),
  );
  for (const [key, argv] of Object.entries(project.checks ?? {})) {
    if (Object.hasOwn(checks, key)) continue;
    if (Object.keys(checks).length >= 16) {
      throw new Error("Invalid swarm.json: checks at most 16 checks across profile and project");
    }
    checks[key] = [...argv];
  }
  const presets: Record<string, PresetConfig> = Object.fromEntries(
    Object.entries(profile.presets ?? {}).map(([key, value]) => {
      const copy: PresetConfig = {
        ...value,
        ...(value.checks ? { checks: [...value.checks] } : {}),
        members: value.members.map(member => ({
          ...member,
          ...(member.paths ? { paths: [...member.paths] } : {}),
        })),
      };
      const local = project.presets && Object.hasOwn(project.presets, key) ? project.presets[key] : undefined;
      return [key, local ? narrowPreset(key, copy, local) : copy];
    }),
  );
  const maxTokens = minCap(profile.maxTokens, project.maxTokens);
  const maxTurns = minCap(profile.maxTurns, project.maxTurns);
  const config: SwarmConfig = {
    models,
    extraTools: narrow([...new Set(profile.extraTools)], project.extraTools),
    compactionModels: ceiling ? narrow(ceiling, requested) : requested ?? [],
    maxWorkers: Math.min(profile.maxWorkers ?? 12, project.maxWorkers ?? 12),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    checks,
    presets,
  };
  if (ceiling !== undefined || requested !== undefined) config.compactionConfigured = true;
  if (roles.size > Object.keys(base).length && Object.values(base).some(role => role.max)) config.profileLimits = base;
  return config;
}

export function mergeConfig(profile: unknown = {}, project: unknown = {}): SwarmConfig {
  return merge(parseFile(profile, "profile swarm.json"), parseFile(project, ".omp/swarm.json"));
}

type ConfigContext = { cwd: string; isProjectTrusted(): boolean };

export function loadSettings(ctx: ConfigContext) {
  const path = join(getAgentDir(), "swarm.json");
  const text = readOptional(path);
  const profile = text === undefined ? defaultProfile() : parseConfig(text, path);
  const projectPath = ctx.isProjectTrusted() ? join(getProjectAgentDir(ctx.cwd), "swarm.json") : undefined;
  const local = projectPath && readOptional(projectPath);
  const project = local !== undefined ? parseConfig(local, projectPath!) : {};
  return { path, projectPath: local === undefined ? undefined : projectPath,
    language: profile.language ?? "en", config: merge(profile, project) };
}

export function loadConfig(ctx: ConfigContext): SwarmConfig {
  return loadSettings(ctx).config;
}

function observer(name: string) {
  return name === "monitor" || name === "narrator";
}

function worker(name: string) {
  return name !== "coordinator" && !observer(name);
}

const reuse = "Give the work to a live worker, or kill one that is finished. Don't work around the limit with another name.";
type Limits = Pick<SwarmConfig, "models" | "maxWorkers" | "profileLimits">;

export function limitReached({ models, maxWorkers, profileLimits }: Limits, live: string[], added: string[]): string | undefined {
  const current = live.filter(worker);
  const joining = added.filter(worker);
  if (current.length + joining.length > maxWorkers) return `Maximum ${maxWorkers} live workers plus monitor. ${reuse}`;
  for (const pools of profileLimits ? [models, profileLimits] : [models]) {
    for (const role of new Set(joining.map(name => roleOf(pools, name)))) {
      const max = pools[role]?.max;
      if (!max) continue;
      const same = (name: string) => roleOf(pools, name) === role;
      const existing = current.filter(same);
      if (existing.length + joining.filter(same).length > max) {
        const names = existing.map(name => `@${name}`).join(", ") || "none";
        return `Maximum ${max} live ${role} worker${max > 1 ? "s" : ""} (swarm.json). Live: ${names}. ${reuse}`;
      }
    }
  }
}

export function describeLimits({ models, maxWorkers, profileLimits }: Limits): string {
  const limits = maxWorkers < 12 ? [`${maxWorkers} in total`] : [];
  for (const [role, { max }] of Object.entries(models)) {
    if (!max) continue;
    const label = role === "default" ? "without a configured role" : role;
    const ceiling = profileLimits?.[role]?.max;
    const shared = ceiling && Object.keys(models).filter(name =>
      name !== role && worker(name) && roleOf(profileLimits!, name) === role);
    if (shared && shared.length) {
      limits.push(`${ceiling} shared across ${label} and ${shared.join(", ")}`);
      if (ceiling === max) continue;
    }
    limits.push(`${max} ${label}`);
  }
  return limits.length ? `The user limits live workers: at most ${limits.join(", ")}. Reuse waiting workers for new work.` : "";
}

export function describeRoles(models: RoleModels): string {
  const roles = Object.keys(models).filter(role => role !== "default" && worker(role));
  const shared: string[] = [];
  const descriptions: string[] = [];
  for (const role of [...roles, "default"]) {
    const { model, spread, skills } = roleConfig(models, role);
    const options = list(model);
    const details: string[] = [];
    if (spread && options && options.length > 1) shared.push(`${role === "default" ? "any other name" : role}: ${options.join(", ")}`);
    else if (options?.length) details.push(options[0]);
    if (skills?.length) details.push(`skills: ${skills.join(", ")}`);
    if (role !== "default") descriptions.push(`${role}${details.length ? ` (${details.join("; ")})` : ""}`);
  }
  const choice = shared.length
    ? `Swarm spreads workers over several models to share the load: ${shared.join("; ")}. Omit model so it picks the least used one. Name one of these models only when the task gives a specific reason; the others stay its fallbacks.`
    : "";
  if (!roles.length) return choice;
  return [`The user configured these worker roles: ${descriptions.join(", ")}. Name a worker with that role, or role-suffix such as ${roles[0]}-api, and omit model so its configuration applies.`, choice].filter(Boolean).join(" ");
}

/** Prefer usable providers with the fewest workers, then the least used model, then list order. */
export function leastUsed(models: string[], load: string[], exhausted?: ReadonlySet<string>): string {
  if (!models.length) throw new Error("No models to choose from");
  const provider = (id: string) => id.slice(0, id.indexOf("/"));
  const shared = new Map<string, number>();
  const own = new Map<string, number>();
  for (const id of load) {
    const key = provider(id);
    shared.set(key, (shared.get(key) ?? 0) + 1);
    own.set(id, (own.get(id) ?? 0) + 1);
  }
  const usable = exhausted && models.some(id => !exhausted.has(id));
  let best = models[0];
  let minShared = Infinity, minOwn = Infinity;
  for (const id of models) {
    if (usable && exhausted.has(id)) continue;
    const total = shared.get(provider(id)) ?? 0;
    const count = own.get(id) ?? 0;
    if (total < minShared || (total === minShared && count < minOwn)) {
      best = id;
      minShared = total;
      minOwn = count;
    }
  }
  return best;
}

export type AdmissionAccess = {
  defaultModel: string;
  /** Canonical provider/id values in the parent session's usable scope. */
  models: readonly string[];
  skills: readonly string[];
  exhausted?: ReadonlySet<string>;
};
export type MemberSettings = {
  model: string;
  models?: string[];
  spread?: boolean;
  level?: RoleConfig["thinking"];
  tools?: string[];
  skills?: string[];
  codemode?: boolean;
  maxTokens?: number;
  maxTurns?: number;
};

/** Pass the host's filtered tool names to report requested tools it cannot expose. */
export function missing(member: Pick<MemberSettings, "tools" | "skills"> & { name: string },
  available: { tools?: readonly string[]; skills: readonly string[] }): string[] {
  const lost: string[] = [];
  if (available.tools) {
    for (const name of member.tools ?? []) if (!available.tools.includes(name)) lost.push(`tool ${name}`);
  }
  for (const name of member.skills ?? []) if (!available.skills.includes(name)) lost.push(`skill ${name}`);
  return lost.length ? [`Not available for @${member.name}, check swarm.json: ${lost.join(", ")}`] : [];
}

export function configured(roles: RoleModels, name: string, access: AdmissionAccess, model?: string, load?: string[]): MemberSettings {
  const role = roleConfig(roles, name);
  const resolve = (id: string) => {
    if (access.models.includes(id)) return id;
    if (!id.includes("/")) {
      const matches = access.models.filter(item => item.slice(item.indexOf("/") + 1) === id);
      if (matches.length === 1) return matches[0];
    }
    throw new Error(`swarm.json model for @${name}: Unavailable or ambiguous model ${id}. Call swarm with action "models".`);
  };
  const chosen = model === undefined ? undefined : resolve(model);
  const options = list(role.model);
  let models = options ? [...new Set(options.map(resolve))] : [chosen ?? resolve(access.defaultModel)];
  if (!models.length || (chosen && !models.includes(chosen))) throw new Error(`Model not allowed for @${name} by swarm.json`);
  const first = chosen ?? (role.spread && load && models.length > 1 ? leastUsed(models, load, access.exhausted) : models[0]);
  const index = models.indexOf(first);
  if (index > 0) models = [...models.slice(index), ...models.slice(0, index)];
  const settings: MemberSettings = { model: first };
  if (models.length > 1) {
    settings.models = models;
    if (role.spread) settings.spread = true;
  }
  if (role.thinking) settings.level = role.thinking;
  if (observer(name)) return { ...settings, tools: [], skills: [] };
  const [error] = missing({ name, skills: role.skills }, access);
  if (error) throw new Error(error);
  if (role.tools) settings.tools = role.tools;
  if (role.skills) settings.skills = role.skills;
  if (role.codemode) settings.codemode = true;
  if (role.maxTokens !== undefined) settings.maxTokens = role.maxTokens;
  if (role.maxTurns !== undefined) settings.maxTurns = role.maxTurns;
  return settings;
}

type Existing = { name: string; group?: string; state: string; model: string };
type Request = { name: string; count?: number; model?: string };
type Assignment = MemberSettings & { name: string; group?: string };

const reservedMemberNames = ["all", "name", "mention", "username", "worker-name"];

export function effectiveTeamCaps(config: SwarmConfig, presetName?: string): { maxTokens?: number; maxTurns?: number } {
  const preset = presetName && Object.hasOwn(config.presets, presetName) ? config.presets[presetName] : undefined;
  return {
    maxTokens: minCap(config.maxTokens, preset?.maxTokens),
    maxTurns: minCap(config.maxTurns, preset?.maxTurns),
  };
}

export function presetMember(members: readonly PresetMember[], name: string, group?: string): PresetMember | undefined {
  let best: PresetMember | undefined;
  for (const member of members) {
    const matches = (value: string | undefined) =>
      value !== undefined && (value === member.name || value.startsWith(`${member.name}-`));
    if ((matches(name) || matches(group)) && (!best || member.name.length > best.name.length)) best = member;
  }
  return best;
}

export function resolvePreset(config: SwarmConfig, name: string): ResolvedPreset {
  if (!Object.hasOwn(config.presets, name)) {
    const available = Object.keys(config.presets);
    if (available.length) throw new Error(`Unknown preset "${name}". Available presets: ${available.join(", ")}.`);
    throw new Error(`Unknown preset "${name}". No presets are configured in swarm.json.`);
  }
  const preset = config.presets[name];
  const checks: string[] = [];
  for (const check of preset.checks ?? []) {
    if (!Object.hasOwn(config.checks, check)) {
      throw new Error(`Preset "${name}" references unconfigured check "${check}".`);
    }
    if (!checks.includes(check)) checks.push(check);
  }
  const maxWorkers = Math.min(config.maxWorkers, preset.maxWorkers ?? config.maxWorkers);
  const maxTokens = minCap(config.maxTokens, preset.maxTokens);
  const maxTurns = minCap(config.maxTurns, preset.maxTurns);
  const used = new Set<string>();
  let total = 0;
  const members: PresetMember[] = [];
  for (const member of preset.members) {
    if (!workerName.test(member.name) || !worker(member.name) || reservedMemberNames.includes(member.name)) {
      throw new Error(`Preset "${name}" has invalid or reserved member name "${member.name}".`);
    }
    const count = member.count ?? 1;
    if (used.has(member.name)) {
      throw new Error(`Preset "${name}" has duplicate or colliding member name "${member.name}".`);
    }
    used.add(member.name);
    if (count > 1) {
      for (let i = 1; i <= count; i++) {
        const expanded = `${member.name}-${i}`;
        if (used.has(expanded)) {
          throw new Error(`Preset "${name}" has duplicate or colliding member name "${expanded}".`);
        }
        used.add(expanded);
      }
    }
    total += count;
    const role = roleConfig(config.models, member.name);
    const memberMaxTokens = minCap(role.maxTokens, member.maxTokens);
    const memberMaxTurns = minCap(role.maxTurns, member.maxTurns);
    members.push({
      ...member,
      ...(member.paths ? { paths: [...member.paths] } : {}),
      ...(memberMaxTokens !== undefined ? { maxTokens: memberMaxTokens } : {}),
      ...(memberMaxTurns !== undefined ? { maxTurns: memberMaxTurns } : {}),
    });
  }
  if (total > maxWorkers) {
    throw new Error(`Preset "${name}" requests ${total} workers, exceeding effective maxWorkers (${maxWorkers}).`);
  }
  return {
    name,
    ...(preset.description !== undefined ? { description: preset.description } : {}),
    maxWorkers,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    checks,
    members,
  };
}

/** Plan the complete batch, including the first monitor, without starting or mutating any member. */
export function admit(config: SwarmConfig, roster: readonly Existing[], requests: readonly Request[], access: AdmissionAccess, presetName?: string): {
  workers: Assignment[]; monitor?: Assignment;
} {
  const used = new Set<string>();
  const live: string[] = [];
  const load: string[] = [];
  for (const member of roster) {
    used.add(member.name);
    if (member.group) used.add(member.group);
    if (member.state !== "killed" && worker(member.name)) {
      live.push(member.name);
      load.push(member.model);
    }
  }
  const reserve = (name: string) => {
    if (!workerName.test(name) || !worker(name) || ["all", "name", "mention", "username", "worker-name"].includes(name)) {
      throw new Error(`Invalid or reserved member name: ${name}. Use a lowercase member name without @.`);
    }
    if (used.has(name)) throw new Error(`Name already used: @${name}. Killed names cannot be reused.`);
    used.add(name);
  };
  const batch: { name: string; group?: string; model?: string }[] = [];
  for (const { name, count = 1, model } of requests) {
    reserve(name);
    if (!Number.isInteger(count) || count < 1 || count > 12) throw new Error("Worker count must be an integer from 1 to 12");
    if (count === 1) batch.push({ name, model });
    else for (let i = 1; i <= count; i++) {
      const member = `${name}-${i}`;
      reserve(member);
      batch.push({ name: member, group: name, model });
    }
  }
  const preset = presetName !== undefined ? resolvePreset(config, presetName) : undefined;
  if (preset && presetName !== undefined) {
    const additions = batch.map(member => ({ ...member, member: presetMember(preset.members, member.name, member.group) }));
    const unmatched = additions.find(item => !item.member);
    if (unmatched) throw new Error(`Worker @${unmatched.name} is not part of active preset "${presetName}".`);
    const counts = new Map<string, number>();
    for (const member of roster) {
      if (member.state === "killed" || !worker(member.name)) continue;
      const matched = presetMember(preset.members, member.name, member.group);
      if (matched) counts.set(matched.name, (counts.get(matched.name) ?? 0) + 1);
    }
    for (const item of additions) {
      const name = item.member!.name;
      counts.set(name, (counts.get(name) ?? 0) + 1);
      if (counts.get(name)! > (item.member!.count ?? 1)) {
        throw new Error(`Preset "${presetName}" allows at most ${item.member!.count ?? 1} worker(s) for member "${name}"`);
      }
    }
  }
  const full = limitReached(config, live, batch.map(member => member.name));
  if (full) throw new Error(full);
  if (preset) {
    const modes = new Set(batch.map(member => presetMember(preset.members, member.name, member.group)?.workspace ?? "shared"));
    if (modes.has("copy") && modes.has("shared")) {
      throw new Error(`Preset "${presetName}" requires separate batches for shared and copy members.`);
    }
  }
  for (const id of config.compactionModels) {
    if (!access.models.includes(id)) throw new Error(`swarm.json compaction model unavailable: ${id}`);
  }
  const workers = batch.map(({ name, group, model }) => {
    const picked = configured(config.models, name, access, model, load);
    load.push(picked.model);
    return { name, ...(group && { group }), ...picked };
  });
  if (!workers.length || used.has("monitor")) return { workers };
  return { workers, monitor: { name: "monitor", ...configured(config.models, "monitor", access) } };
}
