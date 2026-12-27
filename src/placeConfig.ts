import fs from "node:fs";
import path from "node:path";
import { config, type AzulConfig } from "./config.js";
import { log } from "./util/log.js";

/** Settings a place config (`ServerStorage.Azul.Config`) can override. */
export type PlaceSettings = Partial<
  Pick<
    AzulConfig,
    "port" | "scriptExtension" | "suffixModuleScripts" | "rewriteSelfRequires"
  >
>;

const MAX_PORT = 65535;

const SCRIPT_EXTENSIONS = [".luau", ".lua"];

const isBoolean = (value: unknown): boolean => typeof value === "boolean";

const SETTING_RULES: Record<
  keyof PlaceSettings,
  { expected: string; isValid: (value: unknown) => boolean }
> = {
  port: {
    expected: `a whole number between 1 and ${MAX_PORT}`,
    isValid: (value) =>
      Number.isInteger(value) &&
      Number(value) >= 1 &&
      Number(value) <= MAX_PORT,
  },
  scriptExtension: {
    expected: SCRIPT_EXTENSIONS.map((extension) => `"${extension}"`).join(
      " or ",
    ),
    isValid: (value) => SCRIPT_EXTENSIONS.includes(value as string),
  },
  suffixModuleScripts: { expected: "true or false", isValid: isBoolean },
  rewriteSelfRequires: { expected: "true or false", isValid: isBoolean },
};

/** Keeps the valid place settings of `input`, and warns about the invalid ones. */
export function sanitizePlaceSettings(input: object): PlaceSettings {
  const values = input as Record<string, unknown>;
  const settings: Record<string, unknown> = {};

  for (const [key, { expected, isValid }] of Object.entries(SETTING_RULES)) {
    const value = values[key];
    if (value === undefined) continue;

    if (isValid(value)) {
      settings[key] = value;
    } else {
      log.warn(
        `Ignoring "${key}" in the place config: it must be ${expected}, written as a plain value.`,
      );
    }
  }

  return settings;
}

/** Applies place settings over the current config, except the port, which is only read before the server starts. */
export function applyPlaceSettings(settings: PlaceSettings): void {
  Object.assign(config, { ...settings, port: config.port });
}

/**
 * Finds the synced files of the place config, newest first.
 * There's more than one if files from before a `scriptExtension` or `suffixModuleScripts` change were kept.
 */
export function findPlaceConfigFiles(syncDir: string): string[] {
  const configDir = path.resolve(syncDir, "ServerStorage", "Azul");
  const extensions = new Set([...SCRIPT_EXTENSIONS, config.scriptExtension]);

  return [...extensions]
    .flatMap((extension) => [`Config${extension}`, `Config.module${extension}`])
    .map((fileName) => path.join(configDir, fileName))
    .filter((filePath) => fs.existsSync(filePath))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
}

/** Reads the settings from the synced file of the place config, if there is one. */
export function readPlaceSettings(syncDir: string): PlaceSettings {
  const [configFile] = findPlaceConfigFiles(syncDir);
  if (!configFile) return {};

  return sanitizePlaceSettings(
    parsePlaceSettings(fs.readFileSync(configFile, "utf8")),
  );
}

const LUAU_TOKEN = new RegExp(
  [
    /(?:--)?\[(=*)\[[\s\S]*?\]\1\]/, // Block comment or string
    /--[^\n]*/,
    /"(?:\\[\s\S]|[^"\\])*"/,
    /'(?:\\[\s\S]|[^'\\])*'/,
    /`(?:\\[\s\S]|[^`\\])*`/,
    /[A-Za-z_]\w*/,
    /\d[\w.]*/,
    /\S/,
  ]
    .map((pattern) => pattern.source)
    .join("|"),
  "g",
);

/**
 * Reads the place settings from the config's Luau source without running it.
 * Only finds fields directly inside a top-level table. Computed values come back as `null`, which is never valid.
 */
export function parsePlaceSettings(source: string): Record<string, unknown> {
  const tokens = (source.match(LUAU_TOKEN) ?? []).filter(
    (token) => !token.startsWith("--"),
  );
  const settings: Record<string, unknown> = {};
  let depth = 0;

  tokens.forEach((token, index) => {
    if (token === "{") depth++;
    if (token === "}") depth--;

    const isField =
      depth === 1 &&
      Object.hasOwn(SETTING_RULES, token) &&
      ["{", ",", ";"].includes(tokens[index - 1]) &&
      tokens[index + 1] === "=";
    if (!isField) return;

    const isWholeValue = [",", ";", "}"].includes(tokens[index + 3]);
    settings[token] = isWholeValue ? parseLiteral(tokens[index + 2]) : null;
  });

  return settings;
}

function parseLiteral(token: string): string | number | boolean | null {
  if (token === "true") return true;
  if (token === "false") return false;
  if (/^["']/.test(token)) return token.slice(1, -1);
  if (/^\d/.test(token)) return Number(token.replaceAll("_", ""));
  return null;
}
