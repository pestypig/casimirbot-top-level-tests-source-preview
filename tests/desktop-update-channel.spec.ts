import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import channel from "../apps/desktop/scripts/desktop-update-channel.cjs";

const requireDesktop = createRequire(path.resolve("apps/desktop/package.json"));
const { GitHubProvider } = requireDesktop("electron-updater/out/providers/GitHubProvider.js") as {
  GitHubProvider: new (
    options: Record<string, string>,
    updater: Record<string, unknown>,
    runtimeOptions: Record<string, unknown>,
  ) => { getLatestVersion(): Promise<{ tag: string; version: string }> };
};
const { AppUpdater } = requireDesktop("electron-updater/out/AppUpdater.js") as {
  AppUpdater: new (options: undefined, app: { version: string }) => {
    allowPrerelease: boolean;
    allowDowngrade: boolean;
    isUpdateAvailable(info: { version: string }): Promise<boolean>;
  };
};

const { resolveDesktopUpdateChannel } = channel as {
  resolveDesktopUpdateChannel(input: { releaseMode: boolean; environment?: Record<string, string> }): {
    binaryRepository: string;
    publish: Array<Record<string, string>>;
  };
};

describe("desktop binary update channel", () => {
  it("keeps local packages out of every update channel", () => {
    expect(resolveDesktopUpdateChannel({ releaseMode: false })).toEqual({
      binaryRepository: "",
      publish: [],
    });
  });

  it("requires and binds a separate binary-only GitHub repository for signed releases", () => {
    expect(() => resolveDesktopUpdateChannel({
      releaseMode: true,
      environment: {},
    })).toThrow("CASIMIR_DESKTOP_BINARY_REPOSITORY is required");
    expect(() => resolveDesktopUpdateChannel({
      releaseMode: true,
      environment: { CASIMIR_DESKTOP_BINARY_REPOSITORY: "pestypig/casimirbot-" },
    })).toThrow("separate owner/repository");
    expect(resolveDesktopUpdateChannel({
      releaseMode: true,
      environment: { CASIMIR_DESKTOP_BINARY_REPOSITORY: "pestypig/casimirbot-desktop-releases" },
    })).toEqual({
      binaryRepository: "pestypig/casimirbot-desktop-releases",
      publish: [{
        provider: "github",
        owner: "pestypig",
        repo: "casimirbot-desktop-releases",
        releaseType: "draft",
      }],
    });
  });

  it("publishes a full latest release so prefixed alpha tags remain discoverable", async () => {
    const workflow = await readFile(".github/workflows/desktop-release-publish.yml", "utf8");
    const draft = workflow.indexOf('gh release create "$RELEASE_TAG"');
    const verification = workflow.indexOf("Verify uploaded draft assets before publication");
    const publish = workflow.indexOf('gh release edit "$RELEASE_TAG"');
    expect(draft).toBeGreaterThan(-1);
    expect(verification).toBeGreaterThan(draft);
    expect(publish).toBeGreaterThan(verification);
    expect(workflow.slice(draft, verification)).toContain("--draft");
    expect(workflow.slice(publish)).toContain("--draft=false --latest");
    expect(workflow.slice(publish)).not.toMatch(/--prerelease|--latest=false/u);
  });

  it("resolves a prefixed alpha release through the pinned updater's latest.yml path", async () => {
    const tag = "desktop-v0.1.0-alpha.12";
    const requests: string[] = [];
    const responses = [
      `<feed><entry><title>CasimirBot Desktop</title><link href="https://github.com/pestypig/casimirbot-desktop-releases/releases/tag/${tag}"/><content>Release notes</content></entry></feed>`,
      JSON.stringify({ tag_name: tag }),
      "version: 0.1.0-alpha.12\nfiles:\n  - url: CasimirBot-0.1.0-alpha.12-x64-setup.exe\n    sha512: fixture\n",
    ];
    const provider = new GitHubProvider(
      { provider: "github", owner: "pestypig", repo: "casimirbot-desktop-releases" },
      { allowPrerelease: false, currentVersion: "0.1.0-alpha.11", fullChangelog: false },
      { platform: "win32", executor: { request: async (options: { path: string }) => {
        requests.push(options.path);
        return responses[requests.length - 1];
      } } },
    );

    await expect(provider.getLatestVersion()).resolves.toMatchObject({
      tag,
      version: "0.1.0-alpha.12",
    });
    expect(requests).toEqual([
      "/pestypig/casimirbot-desktop-releases/releases.atom",
      "/pestypig/casimirbot-desktop-releases/releases/latest",
      `/pestypig/casimirbot-desktop-releases/releases/download/${tag}/latest.yml`,
    ]);
  });

  it("offers a newer alpha version without admitting a downgrade", async () => {
    const updater = new AppUpdater(undefined, { version: "0.1.0-alpha.11" });
    updater.allowPrerelease = false;
    updater.allowDowngrade = false;
    await expect(updater.isUpdateAvailable({ version: "0.1.0-alpha.12" })).resolves.toBe(true);
    await expect(updater.isUpdateAvailable({ version: "0.1.0-alpha.10" })).resolves.toBe(false);
  });
});
