import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  getProjectPorts,
  reservedHostPorts,
  saveProjectPorts,
} from "../ports-state";

describe("ports state", () => {
  let dir: string;
  let file: string;
  const previous = process.env.CODECONTAINER_PORTS_STATE;

  function setup(): void {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-ports-"));
    file = path.join(dir, "ports.json");
    process.env.CODECONTAINER_PORTS_STATE = file;
  }

  afterEach(() => {
    if (previous === undefined) delete process.env.CODECONTAINER_PORTS_STATE;
    else process.env.CODECONTAINER_PORTS_STATE = previous;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  it("sauvegarde et relit les ports d'un projet", () => {
    setup();
    saveProjectPorts("/projets/facegame", {
      ui: 3001,
      apps: [{ container: 8000, host: 8000, protocol: "tcp" }],
    });
    expect(getProjectPorts("/projets/facegame")).toEqual({
      ui: 3001,
      apps: [{ container: 8000, host: 8000, protocol: "tcp" }],
    });
  });

  it("réserve les ports aux autres projets, pas au projet courant", () => {
    setup();
    saveProjectPorts("/projets/facegame", {
      ui: 3001,
      apps: [{ container: 8000, host: 8000, protocol: "tcp" }],
    });
    saveProjectPorts("/projets/freemap", { ui: 3000, apps: [] });

    expect([...reservedHostPorts("/projets/freemap")].sort()).toEqual([3001, 8000]);
    expect([...reservedHostPorts("/projets/facegame")].sort()).toEqual([3000]);
  });

  it("garde les ports après un remove (fichier persistant)", () => {
    setup();
    saveProjectPorts("/projets/facegame", { ui: 3001, apps: [] });
    saveProjectPorts("/projets/freemap", { ui: 3000, apps: [] });
    expect(getProjectPorts("/projets/facegame")?.ui).toBe(3001);
    expect(fs.existsSync(file)).toBe(true);
  });
});
