import { describe, expect, it } from "vitest";
import { isCodeContainerVolume } from "../volumes";

describe("codecontainer volumes", () => {
  it("reconnaît les volumes d'un sandbox codecontainer", () => {
    for (const suffix of ["docker", "oc-config", "oc-data", "oc-ssh"]) {
      expect(isCodeContainerVolume(`container-facegame-c26f8b36-${suffix}`)).toBe(true);
    }
  });

  it("ignore les volumes des autres outils", () => {
    expect(isCodeContainerVolume("isolatedws-smoke_docker-data")).toBe(false);
    expect(isCodeContainerVolume("freemap-workspace_docker-data")).toBe(false);
    expect(isCodeContainerVolume("container-facegame-c26f8b36-other")).toBe(false);
    expect(isCodeContainerVolume("mycontainer-x-docker")).toBe(false);
  });
});
