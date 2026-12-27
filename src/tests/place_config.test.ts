import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  applyPlaceSettings,
  findPlaceConfigFiles,
  parsePlaceSettings,
  readPlaceSettings,
  sanitizePlaceSettings,
} from "../placeConfig.js";
import { config, defaultConfig } from "../config.js";
import { SyncDaemon } from "../index.js";

function makeProject(files: Record<string, string>): string {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "azul-place-"));
  const configDir = path.join(projectDir, "sync", "ServerStorage", "Azul");
  fs.mkdirSync(configDir, { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    fs.writeFileSync(path.join(configDir, name), source);
  }
  return projectDir;
}

/** Keeps a spawned CLI away from the user's own config */
function isolatedConfigEnv(configRoot: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    APPDATA: configRoot,
    XDG_CONFIG_HOME: configRoot,
    HOME: configRoot,
  };
}

test("parsePlaceSettings reads plain values from the config table only", () => {
  const source = `--!strict
local Types = require(script.PlaceConfigTypes)
local port = 1111
--[[ { port = 2222 } ]]
local config: Types.Config = {
	-- port = 3333,
	sync = { services = { "Workspace" }, port = 4444 },
	port = 8_888, -- { port = 5555 }
	scriptExtension = '.lua';
	suffixModuleScripts = true,
	rewriteSelfRequires = false
}
return config`;

  assert.deepEqual(parsePlaceSettings(source), {
    port: 8888,
    scriptExtension: ".lua",
    suffixModuleScripts: true,
    rewriteSelfRequires: false,
  });
});

test("computed and invalid place settings are ignored", () => {
  const settings = parsePlaceSettings(
    `return { port = BASE_PORT + 1, scriptExtension = ".txt", suffixModuleScripts = isBig(), rewriteSelfRequires = "true" }`,
  );
  assert.deepEqual(sanitizePlaceSettings(settings), {});
  assert.deepEqual(
    sanitizePlaceSettings(parsePlaceSettings("return { port = 8000 + 88 }")),
    {},
  );
  assert.deepEqual(sanitizePlaceSettings({ port: 70000 }), {});
});

test("applying place settings changes everything but the port", () => {
  const before = { ...config };
  try {
    applyPlaceSettings({ port: before.port + 1, scriptExtension: ".lua" });
    assert.deepEqual(config, { ...before, scriptExtension: ".lua" });
  } finally {
    Object.assign(config, before);
  }
});

test("the newest place config file is used, under any of its names", () => {
  const projectDir = makeProject({
    "Config.luau": "return { port = 1000 }",
    "Config.module.lua": "return { port = 2000 }",
  });
  const syncDir = path.join(projectDir, "sync");
  const oldFile = path.join(syncDir, "ServerStorage", "Azul", "Config.luau");
  fs.utimesSync(oldFile, 1, 1);

  assert.equal(findPlaceConfigFiles(syncDir).length, 2);
  assert.deepEqual(readPlaceSettings(syncDir), { port: 2000 });
  assert.deepEqual(readPlaceSettings(projectDir), {});
});

test("azul config --json prints only JSON, and flags win over the place config", () => {
  const projectDir = makeProject({ "Config.luau": "return { port = 8888 }" });
  const cliPath = path.resolve("dist", "cli.js");
  const env = isolatedConfigEnv(projectDir);
  const readJson = (...args: string[]) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [cliPath, "config", "--json", "--sync-dir", "sync", "--debug", ...args],
        { cwd: projectDir, env, encoding: "utf8", stdio: "pipe" },
      ),
    );

  const settings = readJson();
  assert.equal(settings.port, 8888);
  assert.equal(settings.portSource, "placeConfig");
  assert.equal(path.basename(settings.placeConfigPath), "Config.luau");

  const withFlag = readJson("--port", "9000");
  assert.equal(withFlag.port, 9000);
  assert.equal(withFlag.portSource, "flag");
});

test("a saved port 8080 moves to the new default once", () => {
  const projectDir = makeProject({});
  const env = isolatedConfigEnv(projectDir);
  const runConfig = (...args: string[]) =>
    execFileSync(
      process.execPath,
      [path.resolve("dist", "cli.js"), "config", "--debug", ...args],
      { cwd: projectDir, env, encoding: "utf8", stdio: "pipe" },
    ).trim();
  const readPort = () => JSON.parse(runConfig("--json")).port;

  const configPath = runConfig("--path");
  const saveConfig = (settings: object) =>
    fs.writeFileSync(configPath, JSON.stringify(settings));
  const newInstall = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(newInstall.port, defaultConfig.port);

  saveConfig({ port: 8080 });
  assert.equal(readPort(), defaultConfig.port);

  const updated = JSON.parse(fs.readFileSync(configPath, "utf8"));
  saveConfig({ ...updated, port: 8080 });
  assert.equal(readPort(), 8080);

  saveConfig({ port: 9000 });
  assert.equal(readPort(), 9000);
});

test("the daemon applies the place config from Studio and reverts it on disconnect", async () => {
  const previousConfig = { ...config };
  config.syncDir = path.join(makeProject({}), "sync");
  config.port = 0;
  const daemon = new SyncDaemon();
  try {
    (daemon as any).applyPlaceConfig({
      mappings: [],
      port: 9000,
      scriptExtension: ".lua",
      suffixModuleScripts: true,
    });
    assert.equal(config.scriptExtension, ".lua");
    assert.equal(config.suffixModuleScripts, true);
    assert.equal(config.port, 0);

    (daemon as any).applyPlaceConfig(null);
    assert.equal(config.scriptExtension, previousConfig.scriptExtension);
    assert.equal(
      config.suffixModuleScripts,
      previousConfig.suffixModuleScripts,
    );
  } finally {
    await daemon.stop();
    Object.assign(config, previousConfig);
  }
});
