import { describe, expect, it, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { resolveProfile } from "../profiles";
import { DEFAULT_MASKS } from "../profiles";
import { findMaskedPaths, maskFingerprint, matchesMask } from "../masks";

describe("profiles", () => {
  it("full monte tout et active OpenChamber", () => {
    const { profile } = resolveProfile("full");
    expect(profile.mount.mode).toBe("full");
    expect(profile.mount.masks).toEqual([]);
    expect(profile.openchamber.enabled).toBe(true);
    expect(profile.openchamber.docker).toBe(true);
  });

  it("no-env masque les secrets et passe en safety", () => {
    const { profile } = resolveProfile("no-env");
    expect(profile.mount.mode).toBe("mask");
    expect(profile.mount.masks).toEqual(DEFAULT_MASKS);
    expect(profile.openchamber.permissionMode).toBe("safety");
  });

  it("plain désactive OpenChamber et Docker", () => {
    const { profile } = resolveProfile("plain");
    expect(profile.openchamber.enabled).toBe(false);
    expect(profile.openchamber.docker).toBe(false);
    expect(profile.openchamber.chrome).toBe(false);
  });

  it("local monte la config OpenCode de l'hôte", () => {
    const { profile } = resolveProfile("local");
    expect(profile.openchamber.hostConfig).toBe(true);
    expect(profile.openchamber.enabled).toBe(true);
    expect(profile.openchamber.docker).toBe(true);
  });

  it("full garde la config OpenCode générée", () => {
    expect(resolveProfile("full").profile.openchamber.hostConfig).toBe(false);
  });
});

describe("masks", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("matche les .env imbriqués et les répertoires de secrets", () => {
    expect(matchesMask(".env", ".env")).toBe(true);
    expect(matchesMask("sub/.env.local", "**/.env.*")).toBe(true);
    expect(matchesMask("deploy/secrets", "deploy/secrets")).toBe(true);
    expect(matchesMask("certs/server.pem", "**/*.pem")).toBe(true);
    expect(matchesMask("src/main.ts", "**/.env")).toBe(false);
  });

  it("liste les fichiers/dossiers à masquer sans suivre node_modules", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-masks-"));
    fs.mkdirSync(path.join(dir, "deploy/secrets"), { recursive: true });
    fs.writeFileSync(path.join(dir, "deploy/secrets/key.txt"), "secret");
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=1");
    fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules/.env"), "IGNORED=1");

    const masked = findMaskedPaths(dir, DEFAULT_MASKS);
    const rels = masked.map((entry) => entry.rel).sort();
    expect(rels).toContain(".env");
    expect(rels).toContain("deploy/secrets");
    expect(rels).not.toContain("node_modules/.env");
    expect(masked.find((entry) => entry.rel === "deploy/secrets")?.isDir).toBe(true);
  });

  it("change l'empreinte quand un nouveau fichier masquable apparaît", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-masks-"));
    const before = maskFingerprint(dir, DEFAULT_MASKS);
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=1");
    const after = maskFingerprint(dir, DEFAULT_MASKS);
    expect(after).not.toBe(before);
  });
});
