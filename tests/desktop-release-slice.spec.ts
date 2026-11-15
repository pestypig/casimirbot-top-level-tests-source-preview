import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  RELEASE_SLICE_REPORT_SCHEMA,
  RELEASE_SLICE_SCHEMA,
  assertReleaseSliceIdentity,
  assertSafeRepositoryPath,
  auditReleaseSlice,
  classifyReleaseSlicePath,
  findForbiddenOwnedFiles,
  findPathsWithinTrees,
  parsePorcelainV1Z,
  validateReleaseSliceManifest,
} from "../apps/desktop/scripts/release-slice-audit-lib.mjs";
import { stripPersonalP1Environment } from "../scripts/replit-production-smoke-env.mjs";

const repoRoot = path.resolve(".");
const manifestPath = path.join(
  repoRoot,
  "apps/desktop/release-slice.v1.json",
);

const readManifest = async () => validateReleaseSliceManifest(
  JSON.parse(await readFile(manifestPath, "utf8")),
);

describe("desktop release slice audit", () => {
  it("fails the production smoke if any Stage 2 metadata route falls through", async () => {
    const source = await readFile(
      path.join(repoRoot, "scripts/replit-production-smoke.mjs"),
      "utf8",
    );
    for (const route of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource/mcp/device-check",
      "/.well-known/oauth-protected-resource/mcp/local-supervisor-coordination",
    ]) {
      expect(source).toContain(route);
    }
    expect(source).toContain("oauth_device_check_protected_resource");
    expect(source).toContain("oauth_coordination_protected_resource");
    expect(source).toContain('"Host": "casimirbot.com"');
    expect(source).toContain('"X-Forwarded-Proto": "https"');
    expect(source).toContain("readJsonWithExactHost");
    expect(source).toContain("http.request");
    expect(source).not.toContain("{ headers: forwardedHttpsHeaders }");
  });

  it("keeps production P1 gates and keys out of the pg-mem smoke server", async () => {
    const source = await readFile(
      path.join(repoRoot, "scripts/replit-production-smoke.mjs"),
      "utf8",
    );
    expect(source).toContain('DATABASE_URL: "pg-mem://replit-production-smoke"');
    expect(source).toContain("stripPersonalP1Environment(env);");
    const env = {
      DATABASE_URL: "pg-mem://replit-production-smoke",
      CASIMIR_PERSONAL_TOTP_DOMAIN_SCHEMA: "1",
      CASIMIR_PERSONAL_TOTP_FACTOR_KEY_B64: "factor-secret",
      CASIMIR_PERSONAL_MCP_DOMAIN_AUTHORITY: "1",
      CASIMIR_PERSONAL_MCP_DOMAIN_SIGNING_KEY_PKCS8_B64: "signer-secret",
      CASIMIR_PERSONAL_MCP_P1_CONTEXT: "1",
      CASIMIR_PERSONAL_MCP_P1_ISSUE: "1",
      CASIMIR_RESEARCH_MCP: "1",
    };
    stripPersonalP1Environment(env);
    expect(env).toEqual({
      DATABASE_URL: "pg-mem://replit-production-smoke",
      CASIMIR_RESEARCH_MCP: "1",
    });
  });

  it("runs the Stage 2 Agent Connections gate before desktop signing", async () => {
    const workflow = await readFile(
      path.join(repoRoot, ".github/workflows/desktop-release.yml"),
      "utf8",
    );
    const stage2Gate = workflow.indexOf(
      "Run provider-neutral Agent Connections release gate",
    );
    const releasePreflight = workflow.indexOf("Release preflight");
    const signing = workflow.indexOf("Build signed NSIS installer");
    expect(stage2Gate).toBeGreaterThan(-1);
    expect(stage2Gate).toBeLessThan(releasePreflight);
    expect(releasePreflight).toBeLessThan(signing);
    for (const contract of [
      "helix-agent-client-profile.spec.ts",
      "agent-connections.test.ts",
      "AgentConnectionSetup.spec.tsx",
      "helix-mcp-local-supervisor-coordination.test.ts",
      "helix-agent-transports.test.ts",
    ]) {
      expect(workflow).toContain(contract);
    }
    expect(workflow).toContain("helix:environment-harness:docs-audit");
  });

  it("stages, packages, and verifies the one shared Minecraft lifecycle provider", async () => {
    const [stageSource, packagerSource, verifierSource] = await Promise.all([
      readFile(
        path.join(repoRoot, "apps/desktop/scripts/stage-runtime.mjs"),
        "utf8",
      ),
      readFile(
        path.join(repoRoot, "apps/desktop/electron-builder.config.cjs"),
        "utf8",
      ),
      readFile(
        path.join(repoRoot, "apps/desktop/scripts/verify-runtime-tree.mjs"),
        "utf8",
      ),
    ]);
    const provider = "scripts/helix-minecraft-launch-fabric-loopback.ps1";

    expect(stageSource).toContain(provider);
    expect(packagerSource).toContain(provider);
    expect(verifierSource).toContain(provider);
    expect(stageSource).toContain("minecraftFabricLoopbackLifecycle");
    expect(verifierSource).toContain("minecraftLifecycleReceipts");
  });

  it("validates the exact owned/shared release-slice contract", async () => {
    const manifest = await readManifest();
    expect(manifest.schema).toBe(RELEASE_SLICE_SCHEMA);
    expect(manifest.ownedTrees).toEqual([
      "apps/desktop",
      "plugins/casimirbot-device-check",
    ]);
    expect(manifest.ownedFiles).toContain(
      ".github/workflows/desktop-release.yml",
    );
    expect(manifest.ownedFiles).toContain(
      ".github/workflows/desktop-release-publish.yml",
    );
    expect(manifest.ownedFiles).toEqual(expect.arrayContaining([
      "client/src/components/agent-access/AgentConnectionSetup.tsx",
      "client/src/components/workstation/AgentAccessPanel.tsx",
      "scripts/replit-production-smoke.mjs",
      "server/routes/agent-connections.ts",
      "shared/helix-agent-client-profile.ts",
    ]));
    expect(manifest.sharedFiles.map((entry) => entry.path)).toContain(
      "server/mcp/helix-mcp-server.ts",
    );
    expect(manifest.sharedFiles.map((entry) => entry.path)).toEqual(
      expect.arrayContaining([
        "client/src/lib/workstation/profileStorageSync.ts",
        "shared/helix-mcp-evidence-capability-registry.ts",
      ]),
    );
  });

  it.each([
    "../secret.pfx",
    "/absolute/path",
    "apps\\desktop\\main.ts",
    "apps/desktop/*",
  ])("rejects unsafe or ambiguous path %s", (filePath) => {
    expect(() => assertSafeRepositoryPath(filePath)).toThrow(
      "exact normalized repository-relative path",
    );
  });

  it("parses untracked and renamed porcelain records without shell paths", () => {
    expect(parsePorcelainV1Z(
      " M shared.ts\0?? new.ts\0R  next.ts\0old.ts\0",
    )).toEqual([
      {
        path: "shared.ts",
        indexStatus: " ",
        worktreeStatus: "M",
        originalPath: null,
      },
      {
        path: "new.ts",
        indexStatus: "?",
        worktreeStatus: "?",
        originalPath: null,
      },
      {
        path: "next.ts",
        indexStatus: "R",
        worktreeStatus: " ",
        originalPath: "old.ts",
      },
    ]);
  });

  it("separates whole-file, hunk-review, and outside changes", async () => {
    const manifest = await readManifest();
    expect(classifyReleaseSlicePath(
      "apps/desktop/src/main.ts",
      manifest,
    )).toBe("owned");
    expect(classifyReleaseSlicePath("server/routes.ts", manifest)).toBe(
      "shared",
    );
    expect(classifyReleaseSlicePath("MATH_STATUS.md", manifest)).toBe(
      "outside",
    );
  });

  it("rejects generated trees and credential-like files from the slice", () => {
    expect(findPathsWithinTrees([
      "apps/desktop/src/main.ts",
      "apps/desktop/release/CasimirBot.exe",
      "apps/desktop/runtime/manifest.json",
    ], [
      "apps/desktop/release",
      "apps/desktop/runtime",
    ])).toEqual([
      "apps/desktop/release/CasimirBot.exe",
      "apps/desktop/runtime/manifest.json",
    ]);
    expect(findForbiddenOwnedFiles([
      "apps/desktop/src/main.ts",
      "apps/desktop/signing/release.PFX",
    ], [".pfx"])).toEqual([
      "apps/desktop/signing/release.PFX",
    ]);
  });

  it("fails closed when runtime staging is bound to another slice", () => {
    const expected = "a".repeat(64);
    expect(() => assertReleaseSliceIdentity({
      releaseSliceManifestSha256: expected,
    }, expected)).not.toThrow();
    expect(() => assertReleaseSliceIdentity({
      releaseSliceManifestSha256: "b".repeat(64),
    }, expected)).toThrow("does not match source");
    expect(() => assertReleaseSliceIdentity({}, "short")).toThrow(
      "expected release-slice SHA-256 is invalid",
    );
  });

  it("audits the canonical worktree without changing the Git index", async () => {
    const indexBefore = execFileSync(
      "git",
      ["diff", "--cached", "--name-only", "-z"],
      { cwd: repoRoot },
    );
    const report = await auditReleaseSlice({ repoRoot, manifestPath });
    const indexAfter = execFileSync(
      "git",
      ["diff", "--cached", "--name-only", "-z"],
      { cwd: repoRoot },
    );

    expect(report.schema).toBe(RELEASE_SLICE_REPORT_SCHEMA);
    expect(report.verdict).toBe("PASS");
    expect(report.manifestSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(report.ownedPathSetSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(report.sharedPathSetSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(report.forbiddenTrackedPaths).toEqual([]);
    expect(report.forbiddenOwnedFiles).toEqual([]);
    expect(report.missingOwnedFiles).toEqual([]);
    expect(report.markerFailures).toEqual([]);
    expect(indexAfter.equals(indexBefore)).toBe(true);
  });
});
