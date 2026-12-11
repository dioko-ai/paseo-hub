import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { describe, it } from "vitest";
import { resolveHubDataDirectory } from "./data-directory.js";

describe("Hub data directory", () => {
  it("stores Hub data under XDG_DATA_HOME", () => {
    const dataHome = resolve("fixtures", "xdg-data");
    assert.equal(
      resolveHubDataDirectory({
        environment: { XDG_DATA_HOME: dataHome },
        homeDirectory: resolve("fixtures", "home"),
        workingDirectory: resolve("fixtures", "work"),
      }),
      join(dataHome, "carniceria"),
    );
  });

  it("uses the XDG default when XDG_DATA_HOME is absent, empty, or relative", () => {
    const homeDirectory = resolve("fixtures", "home");
    for (const xdgDataHome of [undefined, "", "relative/data"]) {
      assert.equal(
        resolveHubDataDirectory({
          environment: { XDG_DATA_HOME: xdgDataHome },
          homeDirectory,
          workingDirectory: resolve("fixtures", "work"),
        }),
        join(homeDirectory, ".local", "share", "carniceria"),
      );
    }
  });

  it("keeps every defined CARNICERIA_DATA_DIR as an explicit override", () => {
    const explicitDirectory = resolve("fixtures", "explicit-data");
    const workingDirectory = resolve("fixtures", "work");
    assert.equal(
      resolveHubDataDirectory({
        environment: {
          CARNICERIA_DATA_DIR: explicitDirectory,
          XDG_DATA_HOME: resolve("fixtures", "xdg-data"),
        },
        homeDirectory: resolve("fixtures", "home"),
        workingDirectory,
      }),
      explicitDirectory,
    );
    assert.equal(
      resolveHubDataDirectory({
        environment: {
          CARNICERIA_DATA_DIR: "var/carniceria",
          XDG_DATA_HOME: resolve("fixtures", "xdg-data"),
        },
        homeDirectory: resolve("fixtures", "home"),
        workingDirectory,
      }),
      join(workingDirectory, "var", "carniceria"),
    );
    assert.equal(
      resolveHubDataDirectory({
        environment: {
          CARNICERIA_DATA_DIR: "",
          XDG_DATA_HOME: resolve("fixtures", "xdg-data"),
        },
        homeDirectory: resolve("fixtures", "home"),
        workingDirectory,
      }),
      workingDirectory,
    );
  });
});
