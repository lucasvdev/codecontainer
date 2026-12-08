import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "target", "dist", "build"]);

function escapeRegex(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** Glob simple : * ne traverse pas /, ** traverse tout, ? un caractère. */
function globToRegex(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") i++;
        out += ".*";
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += escapeRegex(char);
    }
  }
  return new RegExp(`^${out}$`);
}

export function matchesMask(relativePath: string, pattern: string): boolean {
  const normalized = relativePath.split(path.sep).join("/");
  if (pattern.startsWith("**/")) {
    const tail = pattern.slice(3);
    return globToRegex(tail).test(path.posix.basename(normalized));
  }
  if (!pattern.includes("/")) {
    return globToRegex(pattern).test(path.posix.basename(normalized));
  }
  return globToRegex(pattern).test(normalized);
}

export interface MaskedPath {
  rel: string;
  isDir: boolean;
}

/** Chemins du projet à masquer par un montage (fichiers .env, secrets, clés...). */
export function findMaskedPaths(projectPath: string, patterns: string[]): MaskedPath[] {
  if (patterns.length === 0) return [];
  const found: MaskedPath[] = [];

  const walk = (dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (patterns.some(pattern => matchesMask(childRel, pattern))) {
        found.push({ rel: childRel, isDir: entry.isDirectory() });
        continue;
      }
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) {
        walk(path.join(dir, entry.name), childRel);
      }
    }
  };

  walk(projectPath, "");
  return found;
}

/** Empreinte des chemins masqués : recréer le conteneur si de nouveaux apparaissent. */
export function maskFingerprint(projectPath: string, patterns: string[]): string {
  const entries = findMaskedPaths(projectPath, patterns)
    .map((entry) => `${entry.isDir ? "d" : "f"}:${entry.rel}`)
    .sort();
  return crypto.createHash("sha256").update(entries.join("\n")).digest("hex");
}
