import * as fs from "fs";
import * as path from "path";
import { z } from "zod";
import { PROFILES_PATH } from "./paths";
import { printWarning } from "./utils";

const OpenChamberSchema = z.object({
  enabled: z.boolean().default(true),
  permissionMode: z.enum(["auto", "safety", "ask"]).default("auto"),
  uiPassword: z.string().default(""),
  model: z.string().default("opencode-go/deepseek-v4.1-flash"),
  docker: z.boolean().default(true),
  chrome: z.boolean().default(true),
  autoConnect: z.boolean().default(true),
  hostConfig: z.boolean().default(false),
  envFile: z.string().default(""),
  env: z.record(z.string(), z.string()).default({}),
});

const DEFAULT_PROFILE_OPENCHAMBER = {
  enabled: true,
  permissionMode: "auto" as const,
  uiPassword: "",
  model: "opencode-go/deepseek-v4.1-flash",
  docker: true,
  chrome: true,
  autoConnect: true,
  hostConfig: false,
  envFile: "",
  env: {},
};

const ProfileSchema = z.object({
  extends: z.string().optional(),
  mount: z.object({
    mode: z.enum(["full", "mask"]).default("full"),
    masks: z.array(z.string()).default([]),
  }).default(() => ({ mode: "full" as const, masks: [] })),
  openchamber: OpenChamberSchema.default(() => ({ ...DEFAULT_PROFILE_OPENCHAMBER })),
  ports: z.object({
    ui: z.number().int().positive().default(3000),
    http: z.number().int().positive().default(8080),
    tls: z.number().int().positive().default(8443),
  }).default(() => ({ ui: 3000, http: 8080, tls: 8443 })),
  runArgs: z.array(z.string()).default([]),
});

export type Profile = z.infer<typeof ProfileSchema>;

export const DEFAULT_MASKS = [
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/id_rsa",
  "**/id_ed25519",
  "**/.git-credentials",
  "deploy/secrets",
  "deploy/tls",
];

const fullProfile = (): Profile => ProfileSchema.parse({});

const noEnvProfile = (): Profile => ProfileSchema.parse({
  mount: { mode: "mask", masks: DEFAULT_MASKS },
  openchamber: { permissionMode: "safety" },
});

const plainProfile = (): Profile => ProfileSchema.parse({
  openchamber: { enabled: false, docker: false, chrome: false, autoConnect: false },
});

const localProfile = (): Profile => {
  const base = fullProfile();
  return { ...base, openchamber: { ...base.openchamber, hostConfig: true } };
};

const BUILTINS: Record<string, () => Profile> = {
  full: fullProfile,
  "no-env": noEnvProfile,
  plain: plainProfile,
  local: localProfile,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : override) as T;
  }
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    result[key] = isPlainObject(result[key]) && isPlainObject(value)
      ? deepMerge(result[key], value)
      : value;
  }
  return result as T;
}

function userProfiles(): Record<string, unknown> {
  if (!fs.existsSync(PROFILES_PATH)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(PROFILES_PATH, "utf-8"));
    if (!isPlainObject(parsed)) {
      printWarning(`${PROFILES_PATH} must contain a JSON object, ignored`);
      return {};
    }
    return parsed;
  } catch (error) {
    printWarning(`Cannot read ${PROFILES_PATH}: ${String(error)}`);
    return {};
  }
}

function buildProfile(name: string, seen: Set<string>): Profile | null {
  if (seen.has(name)) {
    printWarning(`Profile inheritance loop: ${[...seen, name].join(" -> ")}`);
    return null;
  }
  seen.add(name);

  const user = userProfiles()[name];
  const extendsName = isPlainObject(user) && typeof user.extends === "string" ? user.extends : "";
  const base = extendsName
    ? buildProfile(extendsName, seen) ?? BUILTINS[extendsName]?.() ?? BUILTINS.full()
    : BUILTINS[name]?.() ?? BUILTINS.full();

  if (user === undefined) {
    return base;
  }
  const parsed = ProfileSchema.safeParse(deepMerge(base, user));
  if (!parsed.success) {
    const issues = parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ");
    printWarning(`Invalid profile '${name}': ${issues}`);
    return null;
  }
  return parsed.data;
}

export function resolveProfile(requested?: string, fallback: string = "local"): { name: string; profile: Profile } {
  const name = requested || fallback || "local";
  const profile = buildProfile(name, new Set()) ?? BUILTINS.local();
  return { name: requested ? name : fallback, profile };
}

export function profileNames(): string[] {
  return [...new Set([...Object.keys(BUILTINS), ...Object.keys(userProfiles())])].sort();
}

export function profilePath(): string {
  return path.relative(process.cwd(), PROFILES_PATH) || PROFILES_PATH;
}
