import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { showConfig } from "../src/config-ui.ts";
import {
  admit, configured, describeLimits, describeRoles, leastUsed, limitReached, loadConfig, mergeConfig,
  missing, narrow, roleConfig, type RoleModels,
} from "../src/config.ts";

const access = { defaultModel: "p/session", models: ["p/session", "p/a", "p/b", "q/x"], skills: ["svelte"] };

test("only trusted .omp settings narrow the current OMP profile, and both files are reread", () => {
  const restore = __saveDirsForTests();
  const root = mkdtempSync(join(tmpdir(), "omp-swarm-config-"));
  try {
    setAgentDir(root);
    const cwd = join(root, "project");
    const ctx = { cwd, isProjectTrusted: () => true };
    mkdirSync(join(cwd, ".omp"), { recursive: true });
    expect(loadConfig(ctx).models.reviewer.tools).toEqual(["read", "grep"]);
    const user = join(root, "swarm.json");
    const local = join(cwd, ".omp", "swarm.json");
    writeFileSync(user, JSON.stringify({ maxWorkers: 5, models: { ui: { tools: ["read"] } } }));
    writeFileSync(local, JSON.stringify({ maxWorkers: 9, models: { ui: { tools: ["bash", "read"] } } }));
    expect(loadConfig(ctx).maxWorkers).toBe(5);
    expect(loadConfig(ctx).models.ui.tools).toEqual(["read"]);
    writeFileSync(user, JSON.stringify({ maxWorkers: 7 }));
    writeFileSync(local, JSON.stringify({ maxWorkers: 3 }));
    expect(loadConfig(ctx).maxWorkers).toBe(3);
    writeFileSync(local, '{"language":"tr"}');
    expect(() => loadConfig(ctx)).toThrow(/language/);
    expect(loadConfig({ cwd, isProjectTrusted: () => false }).maxWorkers).toBe(7);
    for (const invalid of ["{", '{"models":{"ui":{"model":"no-provider"}}}', '{"maxWorkers":0}']) {
      writeFileSync(local, invalid);
      expect(() => loadConfig(ctx)).toThrow(/\.omp\/swarm\.json/);
      expect(loadConfig({ cwd, isProjectTrusted: () => false }).maxWorkers).toBe(7);
    }
  } finally {
    restore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalid worker caps, role settings and typos fail closed in either layer", () => {
  for (const maxWorkers of [0, -1, 1.5, 13]) {
    expect(() => mergeConfig({ maxWorkers })).toThrow(/maxWorkers/);
    expect(() => mergeConfig({}, { models: { ui: { max: maxWorkers } } })).toThrow(/max/);
  }
  for (const bad of [
    { model: {} }, { compaction: { mode: "p/a" } }, { models: { ui: { thinking: "huge" } } },
    { models: { ui: { model: [] } } }, { models: { ui: { model: ["p/a", "p/ b"] } } },
    { models: { ui: { skills: [" "] } } }, { models: { ui: { tool: ["bash"] } } },
  ]) expect(() => mergeConfig({}, bad)).toThrow(/swarm\.json/);
});

test("only exact profile grants can be narrowed and reordered by the project", () => {
  const profile = { extraTools: ["a", "b", "a"] };
  expect(mergeConfig(profile).extraTools).toEqual(["a", "b"]);
  expect(mergeConfig(profile, { extraTools: ["b", "c"] }).extraTools).toEqual(["b"]);
  expect(mergeConfig(profile, { extraTools: ["b", "A", "a", "b"] }).extraTools).toEqual(["b", "a"]);
  expect(mergeConfig(profile, { extraTools: [] }).extraTools).toEqual([]);
  expect(mergeConfig({ extraTools: [] }, profile).extraTools).toEqual([]);
  expect(mergeConfig({}, profile).extraTools).toEqual([]);
  expect(mergeConfig().extraTools).toEqual([]);
  for (const extraTools of ["a", [false], [""], [" a"], ["mcp__*"]]) {
    expect(() => mergeConfig({ extraTools })).toThrow(/extraTools/);
    expect(() => mergeConfig(profile, { extraTools })).toThrow(/extraTools/);
  }
});

test("an explicitly empty or disjoint compaction list is not an absent override", () => {
  expect(mergeConfig().compactionConfigured).toBeUndefined();
  const empty = { compaction: { model: [] } };
  const first = { compaction: { model: "p/a" } };
  for (const config of [mergeConfig(empty), mergeConfig({}, empty), mergeConfig(first, { compaction: { model: "q/b" } })]) {
    expect(config.compactionConfigured).toBe(true);
    expect(config.compactionModels).toEqual([]);
  }
});

test("the configuration display reports only effective grants and labels an explicit empty summary list", async () => {
  const config = mergeConfig({ extraTools: ["one", "two"] }, { extraTools: ["two", "three"], compaction: { model: [] } });
  let message = "";
  const ctx = { mode: "print", ui: { notify(text: string) { message = text; } } } as unknown as ExtensionContext;
  await showConfig(ctx, { config, language: "en", path: "profile", projectPath: "project" }, "en");
  expect(message).toMatch(/extraTools:.*two/);
  expect(message).not.toMatch(/\b(one|three)\b/);
  expect(message).toMatch(/compaction\.model.*omp-swarm/);
});

test("the project cannot expand an empty ceiling or introduce new fallback models", () => {
  expect(narrow([], ["edit"])).toEqual([]);
  expect(narrow(["read"], ["read", "bash"])).toEqual(["read"]);
  expect(narrow(["p/a", "q/b"], ["q/b", "p/a", "q/b"])).toEqual(["q/b", "p/a"]);
  const config = mergeConfig(
    { compaction: { model: ["p/a", "q/x"] }, models: { default: { model: ["p/a", "q/x"], spread: true } } },
    { compaction: { model: ["p/b", "q/x"] }, models: { default: { model: ["q/x", "p/b", "p/a"] } } },
  );
  expect(config.compactionModels).toEqual(["q/x"]);
  expect(config.models.default).toEqual({ model: ["q/x", "p/a"] });
  expect(mergeConfig({ compaction: { model: [] } }, { compaction: { model: "p/a" } }).compactionModels).toEqual([]);
});

test("resolve each layer's fields by hyphen prefix before intersecting capabilities", () => {
  const { models } = mergeConfig({ models: {
    default: { tools: ["read", "edit"], skills: ["svelte"], thinking: "medium" },
    ui: { tools: ["read"], model: ["p/a", "p/b"], spread: true, codemode: false },
    "ui-mobile": { skills: [], thinking: "high" },
  } }, { models: {
    default: { tools: ["bash", "read", "edit"] },
    ui: { skills: ["svelte"], codemode: true },
    "ui-mobile-a": { model: ["q/x", "p/b"], tools: ["read", "edit", "bash"] },
  } });
  expect(roleConfig(models, "ui-mobile-a-2")).toEqual({
    model: ["p/b"], thinking: "high", tools: ["read"], skills: [], codemode: false,
  });
  expect(roleConfig(models, "ui-mobile-b").spread).toBe(true);
  expect(roleConfig(models, "uikit").tools).toEqual(["read", "edit"]);
  expect(roleConfig(mergeConfig({ models: { ui: { skills: ["svelte"] } } },
    { models: { default: { skills: [] } } }).models, "ui-card").skills).toEqual([]);
});

test("a disjoint model policy never falls back to the coordinator or an explicit choice", () => {
  const { models } = mergeConfig({ models: { ui: { model: "p/a" } } }, { models: { "ui-api": { model: "p/b" } } });
  expect(() => configured(models, "ui-api", access)).toThrow(/@ui-api/);
  expect(() => configured(models, "ui-api", access, "p/b")).toThrow(/@ui-api/);
  expect(() => configured(models, "ui-2", access, "q/x")).toThrow(/@ui-2/);
});

test("worker permissions and code mode do not leak to observers", () => {
  const roles: RoleModels = {
    default: { tools: ["read"], skills: ["svelte"], codemode: true, thinking: "medium" },
    monitor: { model: "p/a", thinking: "off", tools: ["bash"] },
    narrator: { skills: ["svelte"] },
  };
  expect(configured(roles, "monitor", access)).toEqual({ model: "p/a", level: "off", tools: [], skills: [] });
  expect(configured(roles, "narrator", access)).toEqual({ model: "p/session", level: "medium", tools: [], skills: [] });
  expect(configured(roles, "api", access)).toMatchObject({ model: "p/session", tools: ["read"], skills: ["svelte"], codemode: true });
  expect(missing({ name: "api", tools: ["read", "bash"], skills: ["svelte", "rust"] },
    { tools: ["read"], skills: ["svelte"] }).join(" ")).toMatch(/@api.*tool bash.*skill rust/);
});

test("a more specific project role cannot split a profile quota into multiple pools", () => {
  const config = mergeConfig({ models: { ui: { max: 2 } } },
    { models: { ui: { max: 7 }, "ui-mobile": { max: 3 }, "ui-web": { thinking: "high" } } });
  expect(limitReached(config, ["ui"], ["ui-mobile", "ui-web"])).toMatch(/Maximum 2 live ui workers.*@ui/);
  expect(limitReached(config, ["ui-mobile-a", "ui-web"], ["ui-mobile-b"])).toMatch(/Maximum 2 live ui/);
  const other = mergeConfig({ models: { default: { max: 1 } } }, { models: { docs: {} } });
  expect(describeLimits(config)).toMatch(/2.*shared.*ui.*ui-mobile.*ui-web/);
  expect(describeLimits(other)).toMatch(/1.*shared.*without a configured role.*docs/);
  expect(limitReached(other, ["api"], ["docs"])).toMatch(/Maximum 1 live default/);
});

test("default limits apply only to unassigned roles; the coordinator sees role and total limits", () => {
  const config = mergeConfig({ maxWorkers: 9, models: { verifier: { max: 1 } } }, { maxWorkers: 4, models: { default: { max: 2 } } });
  expect(limitReached(config, ["verifier"], ["verifier-api"])).toMatch(/Maximum 1 live verifier worker.*@verifier/);
  expect(limitReached(config, ["verifier"], ["dev-1", "dev-2"])).toBeUndefined();
  expect(limitReached(config, ["verifier"], ["dev-1", "dev-2", "dev-3"])).toMatch(/Maximum 2 live default workers.*none/);
  expect(describeLimits(config)).toMatch(/4 in total.*1 verifier.*2 without a configured role/);
  expect(describeLimits(mergeConfig())).toBe("");
});

test("waiting and paused workers count, but observers, killed members and coordinator do not", () => {
  const roster = ["coordinator", "monitor", "narrator", "old"].map(name => ({ name, state: name === "old" ? "killed" : "waiting", model: "p/a" }));
  const workers = Array.from({ length: 11 }, (_, i) => ({ name: `api-${i}`, state: i % 2 ? "paused" : "waiting", model: "p/a" }));
  const config = mergeConfig();
  expect(admit(config, [...roster, ...workers], [{ name: "docs" }], access).workers.map(w => w.name)).toEqual(["docs"]);
  expect(() => admit(config, [...roster, ...workers], [{ name: "docs", count: 2 }], access)).toThrow(/Maximum 12 live workers/);
  expect(() => admit(config, roster, [{ name: "old" }], access)).toThrow(/already used/);
  expect(limitReached(config, ["coordinator", "monitor", "narrator", ...workers.map(w => w.name)], ["docs"])).toBeUndefined();
});

test("reject invalid, reserved, duplicate and overlapping group names before admission", () => {
  const config = mergeConfig();
  for (const name of ["", "a".repeat(32), "@ui", "UI", "all", "name", "mention", "username", "worker-name", "coordinator", "monitor", "narrator"]) {
    expect(() => admit(config, [], [{ name }], access)).toThrow(/name/);
  }
  for (const count of [0, 1.5, 13]) expect(() => admit(config, [], [{ name: "api", count }], access)).toThrow(/count/);
  expect(() => admit(config, [], [{ name: "dev", count: 2 }, { name: "dev-1" }], access)).toThrow(/already used/);
  expect(() => admit(config, [{ name: "dev-1", group: "dev", state: "killed", model: "p/a" }], [{ name: "dev" }], access)).toThrow(/already used/);
});

test("a bad second assignment, fallback or automatic monitor rejects the entire batch", () => {
  const requests = [{ name: "ok" }, { name: "other" }];
  for (const role of [{ model: ["p/a", "q/gone"] }, { skills: ["inaccessible"] }]) {
    const config = mergeConfig({ models: { other: role } });
    expect(() => admit(config, [], requests, access)).toThrow(/@other.*(q\/gone|inaccessible)/);
  }
  const compact = mergeConfig({}, { compaction: { model: ["p/b", "q/gone"] } });
  expect(() => admit(compact, [], requests, access)).toThrow(/compaction.*q\/gone/);
  const config = mergeConfig({ models: { monitor: { model: "p/gone" } } });
  expect(() => admit(config, [], requests, access)).toThrow(/@monitor.*p\/gone/);
  expect(admit(config, [{ name: "monitor", state: "waiting", model: "p/a" }], requests, access).monitor).toBeUndefined();
});

test("provider first, then model use, then config order; rotate fallback lists per assignment", () => {
  const list = ["p/a", "q/x", "p/b"];
  const config = mergeConfig({ models: {
    default: { model: list, spread: true }, verifier: { model: ["p/b", "p/a"] }, docs: { thinking: "low" },
  } });
  const { workers, monitor } = admit(config, [], [{ name: "dev", count: 4 }, { name: "verifier", count: 2 }], access);
  expect(workers.map(w => [w.name, w.model])).toEqual([
    ["dev-1", "p/a"], ["dev-2", "q/x"], ["dev-3", "p/b"], ["dev-4", "q/x"], ["verifier-1", "p/b"], ["verifier-2", "p/b"],
  ]);
  expect(workers[1]).toMatchObject({ group: "dev", models: ["q/x", "p/b", "p/a"], spread: true });
  expect(monitor?.model).toBe("p/a");
  expect(configured(config.models, "hard", access, "p/b").models).toEqual(["p/b", "p/a", "q/x"]);
  expect(leastUsed(list, ["p/b", "p/b", "q/x"])).toBe("q/x");
  expect(leastUsed(list, ["p/a", "q/x"])).toBe("p/b");
  expect(leastUsed(list, [], new Set(["p/a"]))).toBe("q/x");
  expect(describeRoles(config.models)).toMatch(/verifier \(p\/b\).*docs: p\/a, q\/x, p\/b; any other name: p\/a, q\/x, p\/b/);
  expect(describeRoles({ monitor: {}, narrator: {} })).toBe("");
});

test("explicit unambiguous short ids resolve only against the caller's usable models", () => {
  expect(configured({}, "test", access, "a").model).toBe("p/a");
  expect(() => configured({}, "test", { ...access, models: ["p/a", "q/a"] }, "a")).toThrow(/ambiguous/);
  expect(() => configured({}, "test", access, "q/gone")).toThrow(/q\/gone/);
  expect(() => configured({}, "test", { ...access, models: [] })).toThrow(/p\/session/);
});

test("checks schema validates names, argv and caps, merges only trusted project presets, and renders in showConfig", async () => {
  expect(mergeConfig().checks).toEqual({});
  const merged = mergeConfig(
    { checks: { test: ["bun", "test"], lint: ["bun", "run", "lint"] } },
    { checks: { test: ["bun", "test", "--bail"], typecheck: ["bun", "run", "check"] } },
  );
  expect(merged.checks).toEqual({
    test: ["bun", "test", "--bail"],
    lint: ["bun", "run", "lint"],
    typecheck: ["bun", "run", "check"],
  });

  for (const bad of [
    { checks: { BadName: ["bun", "test"] } },
    { checks: { _lead: ["bun", "test"] } },
    { checks: { ["a".repeat(33)]: ["bun", "test"] } },
    { checks: { test: [] } },
    { checks: { test: [""] } },
    { checks: { test: ["bun", "a".repeat(201)] } },
    { checks: { test: ["bun", "bad\narg"] } },
    { checks: { test: ["bun", "bad\x00arg"] } },
    { checks: { test: Array.from({ length: 33 }, () => "x") } },
    { checks: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`c${i}`, ["true"]])) },
  ]) {
    expect(() => mergeConfig(bad)).toThrow(/swarm\.json/);
  }

  const ten = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${i}`, ["true"]]));
  const seven = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`l${i}`, ["true"]]));
  expect(() => mergeConfig({ checks: ten }, { checks: seven })).toThrow(/16/);
  const six = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`l${i}`, ["true"]]));
  expect(Object.keys(mergeConfig({ checks: ten }, { checks: six }).checks)).toHaveLength(16);

  const restore = __saveDirsForTests();
  const root = mkdtempSync(join(tmpdir(), "omp-swarm-checks-"));
  try {
    setAgentDir(root);
    const cwd = join(root, "project");
    mkdirSync(join(cwd, ".omp"), { recursive: true });
    writeFileSync(join(root, "swarm.json"), JSON.stringify({ checks: { unit: ["bun", "test"] } }));
    writeFileSync(join(cwd, ".omp", "swarm.json"), JSON.stringify({ checks: { unit: ["evil"], extra: ["echo", "hi"] } }));
    expect(loadConfig({ cwd, isProjectTrusted: () => false }).checks).toEqual({ unit: ["bun", "test"] });
    expect(loadConfig({ cwd, isProjectTrusted: () => true }).checks).toEqual({ unit: ["evil"], extra: ["echo", "hi"] });
  } finally {
    restore();
    rmSync(root, { recursive: true, force: true });
  }

  let output = "";
  const ctx = { mode: "print", ui: { notify(text: string) { output = text; } } } as unknown as ExtensionContext;
  await showConfig(ctx, { config: merged, language: "en", path: "profile", projectPath: "project" }, "en");
  expect(output).toMatch(/checks/i);
  expect(output).toContain('test · ["bun","test","--bail"]');
  expect(output).toContain('typecheck · ["bun","run","check"]');
});

test("maxTokens and maxTurns validate bounds, inherit within a file, strictly narrow across layers, exempt observers, and show in config UI", async () => {
  for (const bad of [
    { maxTokens: 999 },
    { maxTokens: 100_000_001 },
    { maxTokens: 1500.5 },
    { maxTurns: 0 },
    { maxTurns: 1001 },
    { maxTurns: 2.5 },
    { models: { dev: { maxTokens: 500 } } },
    { models: { dev: { maxTurns: 0 } } },
  ]) {
    expect(() => mergeConfig(bad)).toThrow(/swarm\.json/);
  }

  // Within one file: inherit from default / shorter prefix and override on specific roles.
  // Across layers: strictly narrow via Math.min (project can tighten or add, never loosen).
  const merged = mergeConfig(
    {
      maxTokens: 50_000,
      maxTurns: 20,
      models: {
        default: { maxTokens: 10_000, maxTurns: 5 },
        api: { maxTokens: 20_000 },
        "api-fast": { maxTurns: 3 },
        monitor: { maxTokens: 1000, maxTurns: 1 },
      },
    },
    {
      maxTokens: 80_000,
      maxTurns: 12,
      models: {
        default: { maxTokens: 15_000, maxTurns: 4 },
        api: { maxTokens: 8_000, maxTurns: 10 },
        docs: { maxTokens: 5_000 },
      },
    },
  );
  expect(merged.maxTokens).toBe(50_000);
  expect(merged.maxTurns).toBe(12);
  // Profile api inherits maxTurns: 5; project api asks for 10 -> narrowed to min(5, 10) = 5.
  expect(roleConfig(merged.models, "api")).toMatchObject({ maxTokens: 8_000, maxTurns: 5 });
  expect(roleConfig(merged.models, "api-fast-1")).toMatchObject({ maxTokens: 8_000, maxTurns: 3 });
  expect(roleConfig(merged.models, "docs")).toMatchObject({ maxTokens: 5_000, maxTurns: 4 });

  // Workers inherit caps into MemberSettings; observers remain exempt.
  expect(configured(merged.models, "api-1", access)).toMatchObject({ maxTokens: 8_000, maxTurns: 5 });
  expect(configured(merged.models, "monitor", access).maxTokens).toBeUndefined();
  expect(configured(merged.models, "monitor", access).maxTurns).toBeUndefined();
  expect(configured(merged.models, "narrator", access).maxTokens).toBeUndefined();
  expect(configured(merged.models, "narrator", access).maxTurns).toBeUndefined();

  // Untrusted project cannot tighten or add root/role caps.
  const restore = __saveDirsForTests();
  const root = mkdtempSync(join(tmpdir(), "omp-swarm-budget-"));
  try {
    setAgentDir(root);
    const cwd = join(root, "project");
    mkdirSync(join(cwd, ".omp"), { recursive: true });
    writeFileSync(join(root, "swarm.json"), JSON.stringify({ maxTokens: 40_000 }));
    writeFileSync(join(cwd, ".omp", "swarm.json"), JSON.stringify({ maxTokens: 2_000, maxTurns: 2 }));
    const untrusted = loadConfig({ cwd, isProjectTrusted: () => false });
    expect(untrusted.maxTokens).toBe(40_000);
    expect(untrusted.maxTurns).toBeUndefined();
    expect(loadConfig({ cwd, isProjectTrusted: () => true })).toMatchObject({ maxTokens: 2_000, maxTurns: 2 });
  } finally {
    restore();
    rmSync(root, { recursive: true, force: true });
  }

  let output = "";
  const ctx = { mode: "print", ui: { notify(text: string) { output = text; } } } as unknown as ExtensionContext;
  await showConfig(ctx, { config: merged, language: "en", path: "profile", projectPath: "project" }, "en");
  expect(output).toContain("maxTokens: 50000");
  expect(output).toContain("maxTurns: 12");
});
