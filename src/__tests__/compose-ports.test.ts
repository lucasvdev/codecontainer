import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { appPortsHash, desiredAppPorts, readComposePorts } from "../compose-ports";
import { resolveProfile } from "../profiles";

describe("compose ports", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    delete process.env.CC_TEST_PORT;
  });

  function project(compose: string): string {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-compose-"));
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), compose);
    return dir;
  }

  it("lit les ports publiés, ignore expose et les ports dynamiques", () => {
    const root = project(`
services:
  web:
    ports:
      - "8000:8000"
      - "127.0.0.1:8081:80"
      - "9000"
  db:
    ports:
      - target: 5432
        published: 5432
  api:
    expose:
      - "3000"
`);
    const { file, ports } = readComposePorts(root);
    expect(file).toContain("docker-compose.yml");
    expect([...ports].sort((a, b) => a.port - b.port)).toEqual([
      { port: 5432, protocol: "tcp" },
      { port: 8000, protocol: "tcp" },
      { port: 8081, protocol: "tcp" },
    ]);
  });

  it("interpole les variables et déduplique", () => {
    process.env.CC_TEST_PORT = "8002";
    const root = project(`
services:
  a:
    ports:
      - "\${CC_TEST_PORT:-8000}:8000"
      - "8003:8003"
  b:
    ports:
      - "8003:8003"
`);
    expect(readComposePorts(root).ports).toEqual([
      { port: 8002, protocol: "tcp" },
      { port: 8003, protocol: "tcp" },
    ]);
  });

  it("exclut le port UI et retombe sur 8080/8443 sans compose", () => {
    const profile = resolveProfile("full").profile;
    const root = project(`
services:
  web:
    ports:
      - "3000:3000"
      - "8000:8000"
`);
    expect(desiredAppPorts(profile, root)).toEqual([{ port: 8000, protocol: "tcp" }]);

    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "cc-compose-empty-"));
    try {
      const fallback = desiredAppPorts(profile, empty);
      expect(fallback.map((entry) => entry.port)).toEqual([8080, 8443]);
      expect(appPortsHash(fallback)).not.toBe(appPortsHash([]));
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});
