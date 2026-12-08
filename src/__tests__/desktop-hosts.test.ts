import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { hasOpenChamberHost, removeOpenChamberHost } from "../desktop-hosts";

describe("desktop hosts", () => {
  let dir: string;
  let file: string;
  const previous = process.env.OPENCHAMBER_DESKTOP_SETTINGS;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-hosts-"));
    file = path.join(dir, "settings.json");
    fs.writeFileSync(file, JSON.stringify({
      desktopHosts: [
        { label: "proj", url: "http://127.0.0.1:3000/", apiUrl: "http://127.0.0.1:3000/" },
        { label: "other", url: "http://127.0.0.1:3001/" },
        { label: "proj", url: "http://192.168.1.10:3000/" },
        { label: "proj", url: "http://127.0.0.1:4000/" },
      ],
    }, null, 2));
    process.env.OPENCHAMBER_DESKTOP_SETTINGS = file;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.OPENCHAMBER_DESKTOP_SETTINGS;
    else process.env.OPENCHAMBER_DESKTOP_SETTINGS = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("détecte un hôte local avec le bon label et le bon port", () => {
    expect(hasOpenChamberHost("proj", 3000)).toBe(true);
    expect(hasOpenChamberHost("proj", 3001)).toBe(false);
    expect(hasOpenChamberHost("other", 3001)).toBe(true);
  });

  it("ne supprime que l'hôte local correspondant", () => {
    expect(removeOpenChamberHost("proj", 3000)).toBe(true);
    expect(hasOpenChamberHost("proj", 3000)).toBe(false);

    const updated = JSON.parse(fs.readFileSync(file, "utf-8"));
    const entries = updated.desktopHosts as Array<{ label: string; url: string }>;
    expect(entries.some((entry) => entry.label === "proj" && entry.url.includes("127.0.0.1:4000"))).toBe(true);
    expect(entries.some((entry) => entry.url.includes("192.168.1.10"))).toBe(true);
  });
});
