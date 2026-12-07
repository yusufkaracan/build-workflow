import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configValue, ignoredOwnerSettings, readConfig, OWNER_SETTINGS, parseOwnerSetting, readOwnerSettings, REPO_ROOT, writeOwnerSetting } from "../src/config";

const dir = () => mkdtempSync(join(tmpdir(), "settings-test-"));

describe("owner settings", () => {
  test("validate whole numbers in range", () => {
    expect(parseOwnerSetting("maxPlansPerDay", "6")).toBe(6);
    expect(parseOwnerSetting("maxPlansPerDay", 0)).toBe(0);
    expect(parseOwnerSetting("maxPlansPerDay", 100)).toBe(100);
    for (const bad of [-1, 101, 2.5, "", "6x", "1e1", null, undefined]) expect(typeof parseOwnerSetting("maxPlansPerDay", bad)).toBe("string");
    expect(parseOwnerSetting("reservePct", "15")).toBe(15);
    // A negative reserve plans for more than the week: down to -1000 (a 1100% budget).
    expect(parseOwnerSetting("reservePct", "-250")).toBe(-250);
    expect(parseOwnerSetting("reservePct", -1000)).toBe(-1000);
    for (const bad of [-1001, 101, 12.5, "15%", "-12.5", "--5"]) expect(typeof parseOwnerSetting("reservePct", bad)).toBe("string");
  });

  test("reservePct overrides quota.reservePct and leaves the rest of quota alone", () => {
    const file = join(dir(), "settings.json");
    const base = readConfig(undefined, null, null);
    writeOwnerSetting("reservePct", 7, file);
    writeOwnerSetting("maxPlansPerDay", 4, file);
    expect(readOwnerSettings(file)).toEqual({ reservePct: 7, maxPlansPerDay: 4 });
    const cfg = readConfig(undefined, file, null);
    expect(cfg.quota).toEqual({ ...base.quota, reservePct: 7 });
    expect((cfg as Record<string, unknown>).reservePct).toBeUndefined();
    expect(configValue(cfg, "reservePct")).toBe(7);
    expect(configValue(cfg, "maxPlansPerDay")).toBe(4);
  });

  test("every owner setting reads its config.json value, and an override lands where the pump reads it", () => {
    const base = readConfig(undefined, null, null);
    for (const name of Object.keys(OWNER_SETTINGS) as (keyof typeof OWNER_SETTINGS)[]) {
      const { min, max } = OWNER_SETTINGS[name];
      const v = configValue(base, name);
      expect(Number.isInteger(v) && v >= min && v <= max).toBe(true);
      const file = join(dir(), "settings.json");
      const next = v === max ? min : v + 1;
      writeOwnerSetting(name, next, file);
      const cfg = readConfig(undefined, file, null);
      expect(configValue(cfg, name)).toBe(next);
      expect(Object.keys(cfg).sort()).toEqual(Object.keys(base).sort());
      expect(Object.keys(cfg.quota).sort()).toEqual(Object.keys(base.quota).sort());
    }
    const file = join(dir(), "settings.json");
    writeOwnerSetting("maxWorkers", 2, file);
    writeOwnerSetting("fiveHourStopPct", 80, file);
    const cfg = readConfig(undefined, file, null);
    expect(cfg.maxWorkers).toBe(2);
    expect(cfg.quota.fiveHourStopPct).toBe(80);
    expect(typeof parseOwnerSetting("maxStaleMinutes", 5)).toBe("string");
    expect(typeof parseOwnerSetting("memPerWorkerMb", 0)).toBe("string");
  });

  test("override config.json; bad files and entries are ignored", () => {
    const d = dir();
    const file = join(d, "settings.json");
    expect(readConfig(undefined, file, null).maxPlansPerDay).toBe(readConfig(undefined, null, null).maxPlansPerDay);
    writeOwnerSetting("maxPlansPerDay", 3, file);
    expect(readConfig(undefined, file, null).maxPlansPerDay).toBe(3);
    writeFileSync(file, JSON.stringify({ maxPlansPerDay: 500, maxWorkers: 99 }));
    expect(readOwnerSettings(file)).toEqual({});
    expect(readConfig(undefined, file, null).maxWorkers).toBe(readConfig(undefined, null, null).maxWorkers);
    writeFileSync(file, "{not json");
    expect(readOwnerSettings(file)).toEqual({});
  });

  test("maxWorkers takes 0 to 15", () => {
    expect(OWNER_SETTINGS.maxWorkers.max).toBe(15);
    expect(parseOwnerSetting("maxWorkers", 15)).toBe(15);
    expect(parseOwnerSetting("maxWorkers", "0")).toBe(0);
    expect(parseOwnerSetting("maxWorkers", 16)).toBe("maxWorkers must be a whole number from 0 to 15");
    expect(typeof parseOwnerSetting("maxWorkers", -1)).toBe("string");
    const file = join(dir(), "settings.json");
    writeFileSync(file, JSON.stringify({ maxWorkers: 15 }));
    expect(readConfig(undefined, file, null).maxWorkers).toBe(15);
  });

  test("ignoredOwnerSettings names each entry readOwnerSettings drops, and why", () => {
    const d = dir();
    const file = join(d, "settings.json");
    expect(ignoredOwnerSettings(file)).toEqual([]); // no file
    writeOwnerSetting("maxWorkers", 12, file);
    writeOwnerSetting("reservePct", -250, file);
    expect(ignoredOwnerSettings(file)).toEqual([]);
    writeFileSync(file, JSON.stringify({ maxWorkers: 99, bogus: 1, maxPlansPerDay: 3, reservePct: "15%" }));
    expect(ignoredOwnerSettings(file)).toEqual([
      "maxWorkers = 99 (maxWorkers must be a whole number from 0 to 15)",
      "bogus = 1 (unknown setting)",
      'reservePct = "15%" (reservePct must be a whole number from -1000 to 100)',
    ]);
    // Consistent with what readOwnerSettings keeps.
    expect(readOwnerSettings(file)).toEqual({ maxPlansPerDay: 3 });
    writeFileSync(file, "{not json");
    expect(ignoredOwnerSettings(file)).toEqual(["whole file (not valid JSON)"]);
    for (const body of ["[1]", "null", "7"]) {
      writeFileSync(file, body);
      expect(ignoredOwnerSettings(file)).toEqual(["whole file (not a JSON object)"]);
      expect(readOwnerSettings(file)).toEqual({});
    }
    const folder = join(d, "as-dir.json");
    mkdirSync(folder);
    expect(ignoredOwnerSettings(folder)[0]).toStartWith("whole file (unreadable: ");
  });

  test("a file behind a folder that can't be searched is unreadable, not missing", () => {
    if (process.getuid?.() === 0) return; // root searches any folder
    const locked = join(dir(), "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "settings.json"), JSON.stringify({ maxWorkers: 3 }));
    chmodSync(locked, 0o600);
    try {
      expect(ignoredOwnerSettings(join(locked, "settings.json"))).toEqual([expect.stringMatching(/^whole file \(unreadable: .*EACCES/)]);
      expect(readOwnerSettings(join(locked, "settings.json"))).toEqual({});
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  test("each ignored entry stays on one line", () => {
    const file = join(dir(), "settings.json");
    writeFileSync(file, JSON.stringify({ "x\n✗ gh is authenticated": 1, maxWorkers: "1\r\n2" }));
    const ignored = ignoredOwnerSettings(file);
    expect(ignored).toEqual([
      "x\\n✗ gh is authenticated = 1 (unknown setting)",
      'maxWorkers = "1\\r\\n2" (maxWorkers must be a whole number from 0 to 15)',
    ]);
    for (const e of ignored) expect(e).not.toMatch(/[\r\n]/);
  });

  test("an entry whose value can't be serialized, or is huge, is still only ignored", () => {
    const file = join(dir(), "settings.json");
    // Nested deeper than JSON.stringify can go, though JSON.parse reads it.
    writeFileSync(file, `{"maxWorkers": 3, "deep": ${"[".repeat(50_000)}${"]".repeat(50_000)}, "long": "${"x".repeat(100_000)}", "obj": {"a": 1}}`);
    expect(readOwnerSettings(file)).toEqual({ maxWorkers: 3 });
    expect(ignoredOwnerSettings(file)).toEqual([
      "deep = […] (unknown setting)",
      `long = "${"x".repeat(40)}…" (unknown setting)`,
      "obj = {…} (unknown setting)",
    ]);
    expect(readConfig(undefined, file, null).maxWorkers).toBe(3);
  });

  test("writeOwnerSetting reports what its rewrite drops, by exact key", () => {
    const file = join(dir(), "settings.json");
    writeFileSync(file, JSON.stringify({ maxWorkers: 99, "maxWorkers = legacy": 1, reservePct: 5 }));
    const { settings, dropped } = writeOwnerSetting("maxWorkers", 2, file);
    expect(settings).toEqual({ reservePct: 5, maxWorkers: 2 });
    expect(dropped).toEqual(["maxWorkers = legacy = 1 (unknown setting)"]);
    expect(writeOwnerSetting("maxWorkers", 3, file).dropped).toEqual([]);
  });

  test("agentctl set names each entry its rewrite drops, on stderr, and keeps stdout JSON", () => {
    const home = dir();
    writeFileSync(join(home, "config.json"), JSON.stringify({ grindDir: dir(), owners: ["o"] }));
    const file = join(home, "settings.json");
    const set = (...args: string[]) => Bun.spawnSync([process.execPath, join(REPO_ROOT, "agentctl.ts"), "set", ...args], {
      env: { ...process.env, AGENT_HOME: home }, stdout: "pipe", stderr: "pipe",
    });
    writeFileSync(file, JSON.stringify({ maxWorkers: 99 }));
    let p = set("maxPlansPerDay", "4");
    expect(p.exitCode).toBe(0);
    expect(p.stderr.toString()).toBe(`dropped from ${file}: maxWorkers = 99 (maxWorkers must be a whole number from 0 to 15)\n`);
    expect(JSON.parse(p.stdout.toString()).settings.maxWorkers.max).toBe(15);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ maxPlansPerDay: 4 });
    // Nothing dropped: nothing printed. An invalid entry for the setting being set is replaced, not dropped.
    p = set("maxWorkers", "15");
    expect(p.exitCode).toBe(0);
    expect(p.stderr.toString()).toBe("");
    writeFileSync(file, JSON.stringify({ maxWorkers: 99 }));
    expect(set("maxWorkers", "2").stderr.toString()).toBe("");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ maxWorkers: 2 });
    p = set("maxWorkers", "16");
    expect(p.exitCode).not.toBe(0);
    expect(p.stderr.toString()).toContain("maxWorkers must be a whole number from 0 to 15");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ maxWorkers: 2 });
  });
});
