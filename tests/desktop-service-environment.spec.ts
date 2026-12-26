import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import {
  DESKTOP_LOCAL_DATABASE_RELATIVE_PATH,
  buildDesktopServiceEnvironment,
  resolveDesktopRoomAuthority,
  resolveDesktopServiceHeapLimitMb,
  resolveDesktopUserDataOverride,
} from "../apps/desktop/src/service-environment";

const TEST_PROVIDER_CREDENTIAL_KEY = Buffer.alloc(32, 7).toString("base64url");
const TEST_PROVIDER_CREDENTIAL_BROKER = Object.freeze({
  origin: "http://127.0.0.1:43122",
  token: TEST_PROVIDER_CREDENTIAL_KEY,
});
const TEST_MCP_TRANSITION_BROKER = Object.freeze({
  origin: "http://127.0.0.1:43123",
  token: Buffer.alloc(32, 8).toString("base64url"),
});
const TEST_DEVICE_ID = `desktop_device_${Buffer.alloc(16, 3).toString("base64url")}`;

describe("desktop service environment", () => {
  it("opens the private bounty only for a configured pair and keeps robot control disabled", () => {
    const profile = mkdtempSync(path.join(tmpdir(), "casimir-bounty-pair-"));
    const build = (privateBuild: boolean, processEnv: NodeJS.ProcessEnv = {}) =>
      buildDesktopServiceEnvironment({ privateBuild, processEnv, packagedBuild: true, userDataPath: profile,
        serviceOrigin: "http://127.0.0.1:43121", providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
        mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER, friendsPartiesCoordinationBroker: null, deviceId: TEST_DEVICE_ID });
    try {
      mkdirSync(path.join(profile, "state"));
      const settings = path.join(profile, "state", "spike-bounty-pilot.json");
      expect(build(true).CASIMIR_SPIKE_BOUNTY_PILOT).toBeUndefined();
      writeFileSync(settings, JSON.stringify({ requesterProfileId: "guide", workerProfileId: "worker" }));
      expect(build(true)).toMatchObject({ CASIMIR_SPIKE_BOUNTY_PILOT: "1",
        CASIMIR_REMOTE_WORK_PILOT_SHOP_PROFILE: "guide", CASIMIR_REMOTE_WORK_PILOT_OPERATOR_PROFILE: "worker" });
      expect(build(true).CASIMIR_REMOTE_WORK_PILOT).toBeUndefined();
      expect(build(false).CASIMIR_SPIKE_BOUNTY_PILOT).toBeUndefined();
      expect(build(true, { CASIMIR_SPIKE_BOUNTY_PILOT: "0" }).CASIMIR_SPIKE_BOUNTY_PILOT).toBeUndefined();
      writeFileSync(settings, JSON.stringify({ requesterProfileId: "guide", workerProfileId: "guide" }));
      expect(build(true).CASIMIR_SPIKE_BOUNTY_PILOT).toBeUndefined();
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  it("opens the simulator for its enrolled private installation without adding camera or bounty access", () => {
    const profile = mkdtempSync(path.join(tmpdir(), "casimir-simulator-pair-"));
    const onWorkPilotPairConflict = vi.fn();
    const build = (processEnv: NodeJS.ProcessEnv = {}, privateBuild = true) =>
      buildDesktopServiceEnvironment({ privateBuild, processEnv, onWorkPilotPairConflict, packagedBuild: true, userDataPath: profile,
        serviceOrigin: "http://127.0.0.1:43121", providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
        mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER, friendsPartiesCoordinationBroker: null, deviceId: TEST_DEVICE_ID });
    try {
      const state = path.join(profile, "state");
      mkdirSync(state);
      const simulatorFile = path.join(state, "remote-work-simulator.json");
      const savePair = (shopProfileId: string, operatorProfileId: string) =>
        writeFileSync(simulatorFile, JSON.stringify({ shopProfileId, operatorProfileId }));
      savePair("shop", "operator");
      const simulatorOnly = build({ CASIMIR_REMOTE_WORK_CAMERA: "1", CASIMIR_REMOTE_WORK_NATIVE: "1" });
      expect(simulatorOnly).toMatchObject({
        CASIMIR_REMOTE_WORK_PILOT: "1", CASIMIR_REMOTE_WORK_PILOT_SHOP_PROFILE: "shop",
        CASIMIR_REMOTE_WORK_PILOT_OPERATOR_PROFILE: "operator",
      });
      expect(simulatorOnly.CASIMIR_SPIKE_BOUNTY_PILOT).toBeUndefined();
      expect(simulatorOnly.CASIMIR_REMOTE_WORK_CAMERA).toBeUndefined();
      expect(simulatorOnly.CASIMIR_REMOTE_WORK_NATIVE).toBeUndefined();
      expect(build({}, false).CASIMIR_REMOTE_WORK_PILOT).toBeUndefined();
      expect(build({ CASIMIR_REMOTE_WORK_PILOT: "0" }).CASIMIR_REMOTE_WORK_PILOT).toBeUndefined();
      expect(build({ CASIMIR_REMOTE_WORK_PILOT: "1" }).CASIMIR_REMOTE_WORK_PILOT).toBeUndefined();
      const override = {
        CASIMIR_REMOTE_WORK_PILOT: "1", CASIMIR_REMOTE_WORK_PILOT_SHOP_PROFILE: "second-shop",
        CASIMIR_REMOTE_WORK_PILOT_OPERATOR_PROFILE: "second-operator",
      };
      expect(build(override)).toMatchObject(override);
      expect(build(override, false).CASIMIR_REMOTE_WORK_PILOT).toBeUndefined();

      writeFileSync(path.join(state, "spike-bounty-pilot.json"),
        JSON.stringify({ requesterProfileId: "shop", workerProfileId: "operator" }));
      expect(build()).toMatchObject({ CASIMIR_SPIKE_BOUNTY_PILOT: "1", CASIMIR_REMOTE_WORK_PILOT: "1" });
      for (const [shop, operator] of [["another-shop", "another-operator"], ["operator", "shop"], ["shop", "shop"]]) {
        savePair(shop, operator);
        const conflict = build();
        expect(conflict.CASIMIR_REMOTE_WORK_PILOT).toBeUndefined();
        expect(conflict).toMatchObject({
          CASIMIR_SPIKE_BOUNTY_PILOT: "1", CASIMIR_REMOTE_WORK_PILOT_SHOP_PROFILE: "shop",
          CASIMIR_REMOTE_WORK_PILOT_OPERATOR_PROFILE: "operator",
        });
      }
      writeFileSync(simulatorFile, "{");
      expect(build().CASIMIR_REMOTE_WORK_PILOT).toBeUndefined();
      expect(onWorkPilotPairConflict.mock.calls).toEqual([[], []]);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });
  it("gives large retained snapshots more restore heap without changing the normal profile", () => {
    const profile = mkdtempSync(path.join(tmpdir(), "casimir-service-heap-"));
    try {
      expect(resolveDesktopServiceHeapLimitMb(profile)).toBe(1_024);
      const snapshot = path.join(profile, DESKTOP_LOCAL_DATABASE_RELATIVE_PATH);
      mkdirSync(path.dirname(snapshot), { recursive: true });
      writeFileSync(snapshot, "");
      expect(resolveDesktopServiceHeapLimitMb(profile)).toBe(1_024);
      truncateSync(snapshot, 256 * 1024 * 1024);
      expect(resolveDesktopServiceHeapLimitMb(profile)).toBe(1_536);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  it.each([
    [true, "1", "1"], [true, undefined, undefined], [false, "1", undefined],
  ])("forwards the Discover preview switch only for an explicitly opted-in private build", (privateBuild, flag, expected) => {
    const environment = buildDesktopServiceEnvironment({
      processEnv: { HELIX_FRIENDS_DISCOVER_LOCAL_PREVIEW: flag },
      privateBuild, packagedBuild: true, userDataPath: "C:/Users/person/CasimirBot",
      serviceOrigin: "http://127.0.0.1:43121", providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER, friendsPartiesCoordinationBroker: null, deviceId: TEST_DEVICE_ID,
    });
    expect(environment.HELIX_FRIENDS_DISCOVER_LOCAL_PREVIEW).toBe(expected);
  });
  it("derives Solar Inbox from the private isolated profile without a launch flag", () => {
    for (const [privateBuild, isolatedTestProfile, discover, expected] of [
      [true, true, "1", "1"],
      [true, false, "1", undefined],
      [true, true, undefined, "1"],
      [false, true, "1", undefined],
    ] as const) {
      const env = buildDesktopServiceEnvironment({
        processEnv: { HELIX_FRIENDS_DISCOVER_LOCAL_PREVIEW: discover, HELIX_FRIENDS_SOLAR_INBOX_ISOLATED_PROFILE: "1" },
        privateBuild, isolatedTestProfile, packagedBuild: true, userDataPath: "C:/Users/person/CasimirBot",
        serviceOrigin: "http://127.0.0.1:43121", providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
        mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER, friendsPartiesCoordinationBroker: null, deviceId: TEST_DEVICE_ID,
      });
      expect(env.HELIX_FRIENDS_SOLAR_INBOX_ISOLATED_PROFILE).toBe(expected);
    }
  });
  it("admits the Organic Interfaces Minecraft test only for an explicit isolated private package launch", () => {
    for (const flags of [
      { privateBuild: true, packagedBuild: true, isolatedTestProfile: true, organicMinecraftTest: true },
      { privateBuild: false, packagedBuild: true, isolatedTestProfile: true, organicMinecraftTest: true },
      { privateBuild: true, packagedBuild: false, isolatedTestProfile: true, organicMinecraftTest: true },
      { privateBuild: true, packagedBuild: true, isolatedTestProfile: false, organicMinecraftTest: true },
      { privateBuild: true, packagedBuild: true, isolatedTestProfile: true, organicMinecraftTest: false },
    ]) {
      const userDataPath = path.resolve("test-profile");
      const environment = buildDesktopServiceEnvironment({
        ...flags, processEnv: { CASIMIR_ORGANIC_MINECRAFT_TEST_DIR: "ignored" }, userDataPath,
        serviceOrigin: "http://127.0.0.1:43121", providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
        mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER, friendsPartiesCoordinationBroker: null, deviceId: TEST_DEVICE_ID,
      });
      expect(environment.CASIMIR_ORGANIC_MINECRAFT_TEST_DIR).toBe(Object.values(flags).every(Boolean)
        ? path.join(userDataPath, "organic-minecraft-test") : undefined);
    }
  });
  it("exposes companion disclosure only in an installed private host", () => {
    for (const [privateBuild, packagedBuild] of [
      [true, true], [true, false], [false, true],
    ] as const) {
      const environment = buildDesktopServiceEnvironment({
        processEnv: { DISCORD_TASK_TRANSCRIPT_SHARING_ENABLED: "1" },
        privateBuild, packagedBuild,
        userDataPath: "C:\\Users\\person\\CasimirBot",
        serviceOrigin: "http://127.0.0.1:43121",
        providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
        mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
        friendsPartiesCoordinationBroker: null,
        deviceId: TEST_DEVICE_ID,
      });
      expect(environment.DISCORD_TASK_TRANSCRIPT_SHARING_ENABLED)
        .toBe(privateBuild && packagedBuild ? "1" : undefined);
    }
  });
  it.each(["private", "signed"])("forwards an explicit task-read client opt-in with protected OAuth storage in a %s host", mode => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const environment = buildDesktopServiceEnvironment({
      processEnv: { CASIMIR_PRIVATE_SETUP_CONTRACT: "1", CASIMIR_PERSONAL_MCP_P1_CONTEXT: "1", CASIMIR_PERSONAL_MCP_P1_ISSUE: "1",
        CASIMIR_PERSONAL_MCP_DOMAIN_TRUST_KEY_ID: "fixture-domain-key",
        CASIMIR_PERSONAL_MCP_DOMAIN_PUBLIC_KEY_SPKI_B64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
        CASIMIR_DISCORD_AGENT_TASK_CLIENT_ENABLED: "1", CASIMIR_DISCORD_AGENT_TASKS_ENABLED: "1", CASIMIR_SOLAR_LIVE_ENABLED: "1",
        HELIX_AGENT_OAUTH_ISSUER: "https://fixture.auth0.test/", HELIX_AGENT_OAUTH_AUDIENCE: "https://casimirbot.com/mcp" },
      privateBuild: mode === "private", signedP1SetupContract: mode === "signed", packagedBuild: true,
      setupContractExecutableSha256: "b".repeat(64), setupContractPackageSha256: "c".repeat(64), programOAuthKey: TEST_PROVIDER_CREDENTIAL_KEY,
      userDataPath: "C:\\Users\\person\\CasimirBot", serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER, mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      friendsPartiesCoordinationBroker: null, deviceId: TEST_DEVICE_ID,
    });
    expect(environment.CASIMIR_DISCORD_AGENT_TASK_CLIENT_ENABLED).toBe("1");
    expect(environment.CASIMIR_PROGRAM_OAUTH_GRANT_PATH).toBeDefined();
    expect(environment.CASIMIR_DISCORD_AGENT_TASKS_ENABLED).toBeUndefined(); expect(environment.CASIMIR_SOLAR_LIVE_ENABLED).toBeUndefined();
  });
  it.each(["no_opt_in", "not_exact", "no_storage", "wrong_audience", "no_issuer"])("keeps the task-read client disabled for %s", mode => {
    const environment = buildDesktopServiceEnvironment({
      processEnv: { CASIMIR_PRIVATE_SETUP_CONTRACT: mode === "no_storage" ? "0" : "1",
        CASIMIR_DISCORD_AGENT_TASK_CLIENT_ENABLED: mode === "no_opt_in" ? undefined : mode === "not_exact" ? "true" : "1",
        HELIX_AGENT_OAUTH_ISSUER: mode === "no_issuer" ? undefined : "https://fixture.auth0.test/",
        HELIX_AGENT_OAUTH_AUDIENCE: mode === "wrong_audience" ? "https://other.test/mcp" : "https://casimirbot.com/mcp" },
      privateBuild: true, packagedBuild: true, setupContractExecutableSha256: "b".repeat(64), setupContractPackageSha256: "c".repeat(64),
      programOAuthKey: TEST_PROVIDER_CREDENTIAL_KEY, userDataPath: "C:\\Users\\person\\CasimirBot", serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER, mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      friendsPartiesCoordinationBroker: null, deviceId: TEST_DEVICE_ID,
    });
    expect(environment.CASIMIR_DISCORD_AGENT_TASK_CLIENT_ENABLED).toBeUndefined();
  });
  it("fails an opted-in private launch without the native protected OAuth key", () => {
    expect(() => buildDesktopServiceEnvironment({
      processEnv: { CASIMIR_PRIVATE_SETUP_CONTRACT: "1" }, privateBuild: true,
      packagedBuild: true, setupContractExecutableSha256: "b".repeat(64),
      setupContractPackageSha256: "c".repeat(64),
      userDataPath: "C:\\Users\\person\\CasimirBot",
      serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      friendsPartiesCoordinationBroker: null, deviceId: TEST_DEVICE_ID,
    })).toThrow("Setup contract requires a protected program OAuth key");
  });
  it.each([
    [false, false, undefined, undefined],
    [false, true, "1", undefined],
    [true, false, "1", undefined],
    [true, true, undefined, undefined],
    [true, true, "true", undefined],
    [true, true, " 1 ", undefined],
    [true, true, "1", "1"],
  ])("forwards setup-contract opt-in only for an exact packaged private launch (%s/%s/%s)",
    (privateBuild, packagedBuild, optIn, expected) => {
      const environment = buildDesktopServiceEnvironment({
        processEnv: { CASIMIR_PRIVATE_SETUP_CONTRACT: optIn },
        privateBuild, packagedBuild,
        setupContractExecutableSha256: "b".repeat(64),
        setupContractPackageSha256: "c".repeat(64),
        programOAuthKey: TEST_PROVIDER_CREDENTIAL_KEY,
        userDataPath: "C:\\Users\\person\\CasimirBot",
        serviceOrigin: "http://127.0.0.1:43121",
        providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
        mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
        friendsPartiesCoordinationBroker: null,
        deviceId: TEST_DEVICE_ID,
      });
      expect(environment.CASIMIR_PRIVATE_SETUP_CONTRACT).toBe(expected);
      expect(environment.CASIMIR_SETUP_CONTRACT_ENABLED).toBe(expected);
      expect(environment.CASIMIR_SETUP_CONTRACT_EXECUTABLE_SHA256)
        .toBe(expected ? "b".repeat(64) : undefined);
      expect(environment.CASIMIR_SETUP_CONTRACT_PACKAGE_SHA256)
        .toBe(expected ? "c".repeat(64) : undefined);
      expect(environment.CASIMIR_PROGRAM_OAUTH_ENCRYPTION_KEY)
        .toBe(expected ? TEST_PROVIDER_CREDENTIAL_KEY : undefined);
      expect(environment.CASIMIR_PROGRAM_OAUTH_GRANT_PATH)
        .toBe(expected ? path.join("C:\\Users\\person\\CasimirBot", "security", "program-oauth-grant.bin") : undefined);
    });
  it("fails an opted-in private launch without a native executable digest", () => {
    expect(() => buildDesktopServiceEnvironment({
      processEnv: { CASIMIR_PRIVATE_SETUP_CONTRACT: "1" }, privateBuild: true,
      packagedBuild: true,
      userDataPath: "C:\\Users\\person\\CasimirBot",
      serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      friendsPartiesCoordinationBroker: null, deviceId: TEST_DEVICE_ID,
    })).toThrow("Setup contract requires native executable and package SHA-256");
  });
  it("fails an opted-in private launch with only the EXE digest", () => {
    expect(() => buildDesktopServiceEnvironment({
      processEnv: { CASIMIR_PRIVATE_SETUP_CONTRACT: "1" }, privateBuild: true,
      packagedBuild: true, setupContractExecutableSha256: "b".repeat(64),
      userDataPath: "C:\\Users\\person\\CasimirBot",
      serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      friendsPartiesCoordinationBroker: null, deviceId: TEST_DEVICE_ID,
    })).toThrow("Setup contract requires native executable and package SHA-256");
  });
  it.each([
    [undefined, undefined, undefined], ["1", undefined, undefined], [undefined, "1", undefined],
    ["1", "true", undefined], ["1", " 1 ", undefined], ["1", "1", "1"],
  ])("requires exact Home/runtime opt-ins (%s/%s) without exporting artifact paths", (home, runtime, expected) => {
    const environment = buildDesktopServiceEnvironment({
      processEnv: { HELIX_PRIVATE_ENVIRONMENT_HOME: home, HELIX_PRIVATE_CLOCK_RUNTIME: runtime,
        HELIX_PRIVATE_CLOCK_RUNTIME_ROOT: "C:\\native-only", HELIX_PRIVATE_CLOCK_RUNTIME_COMMAND: "never-export" },
      userDataPath: "C:\\Users\\person\\CasimirBot", serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER, mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      friendsPartiesCoordinationBroker: null, deviceId: TEST_DEVICE_ID,
    });
    expect(environment.HELIX_PRIVATE_CLOCK_RUNTIME).toBe(expected);
    expect(environment.HELIX_PRIVATE_CLOCK_RUNTIME_ROOT).toBeUndefined();
    expect(environment.HELIX_PRIVATE_CLOCK_RUNTIME_COMMAND).toBeUndefined();
  });
  it("inherits only the Windows process allowlist", () => {
    const environment = buildDesktopServiceEnvironment({
      processEnv: {
        SystemRoot: "C:\\Windows",
        PATH: "C:\\Windows\\System32",
        DATABASE_URL: "postgres://must-not-cross-the-boundary",
        OPENAI_API_KEY: "must-not-cross-the-boundary",
        HELIX_PROVIDER_CREDENTIAL_ENCRYPTION_KEY:
          Buffer.alloc(32, 9).toString("base64url"),
        NODE_OPTIONS: "--require=must-not-cross-the-boundary",
        HELIX_LOCAL_DB_PATH: "C:\\untrusted\\override.json",
        CASIMIR_SETUP_CONTRACT_JOURNAL_PATH: "C:\\untrusted\\contract.json",
        VOICE_LANE_CRASH_BREADCRUMB_DIR: "C:\\untrusted\\diagnostics",
        TRAINING_TRACE_AUDIT_PATH: "C:\\untrusted\\training-trace.jsonl",
      },
      userDataPath: "C:\\Users\\person\\AppData\\Roaming\\CasimirBot",
      serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      deviceId: TEST_DEVICE_ID,
    });

    expect(environment.SystemRoot).toBe("C:\\Windows");
    expect(environment.PATH).toBe("C:\\Windows\\System32");
    expect(environment.DATABASE_URL).toBeUndefined();
    expect(environment.OPENAI_API_KEY).toBeUndefined();
    expect(environment.HELIX_PROVIDER_CREDENTIAL_ENCRYPTION_KEY).toBeUndefined();
    expect(environment.NODE_OPTIONS).toBeUndefined();
    expect(environment.HELIX_LOCAL_DB_PATH).not.toBe(
      "C:\\untrusted\\override.json",
    );
    expect(environment.CASIMIR_SETUP_CONTRACT_JOURNAL_PATH).toBe(path.join(
      "C:\\Users\\person\\AppData\\Roaming\\CasimirBot",
      "state", "setup-contract-requests.json",
    ));
    expect(environment.VOICE_LANE_CRASH_BREADCRUMB_DIR).toBe(path.join(
      "C:\\Users\\person\\AppData\\Roaming\\CasimirBot",
      "logs",
      "diagnostics",
    ));
    expect(environment.TRAINING_TRACE_AUDIT_PATH).toBe(path.join(
      "C:\\Users\\person\\AppData\\Roaming\\CasimirBot",
      "state",
      "training-trace.jsonl",
    ));
  });

  it("enables GPT Live through the native broker without exposing the OpenAI key", () => {
    const environment = buildDesktopServiceEnvironment({
      processEnv: {
        OPENAI_API_KEY: "must-remain-native-only",
      },
      userDataPath: "C:\\Users\\person\\AppData\\Roaming\\CasimirBot",
      serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: {
        ...TEST_PROVIDER_CREDENTIAL_BROKER,
        openAiRealtimeAvailable: true,
      },
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      deviceId: TEST_DEVICE_ID,
    });

    expect(environment.OPENAI_API_KEY).toBeUndefined();
    expect(environment).toMatchObject({
      HELIX_NATIVE_OPENAI_REALTIME_BROKER_ENABLED: "1",
      HELIX_REALTIME_SESSION_DESCRIPTOR_ENABLED: "1",
      HELIX_REALTIME_SESSION_ADAPTER_ENABLED: "1",
      HELIX_REALTIME_SESSION_LIVE_TRANSPORT_ENABLED: "1",
      HELIX_REALTIME_SESSION_OPENAI_CONTRACT_ENABLED: "1",
    });
  });

  it("inherits only the exact developer pilot policy and bounded C3 evidence root", () => {
    const environment = buildDesktopServiceEnvironment({
      processEnv: {
        HELIX_DEVELOPER_PROFILE_IDS:
          " profile:developer-one,developer@example.com ",
        HELIX_PRIVATE_COMPANION_C3_WORKSPACE_ROOT:
          " C:\\acceptance\\canonical-workspace ",
        HELIX_PRIVATE_ENVIRONMENT_HOME: "1",
        HELIX_LOCAL_PROFILE_PASSWORD_HASH: "must-not-flow",
        HELIX_LOCAL_PROFILE_PASSWORD: "must-not-flow",
      },
      userDataPath: "C:\\Users\\person\\AppData\\Roaming\\CasimirBot",
      serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      deviceId: TEST_DEVICE_ID,
    });

    expect(environment.HELIX_DEVELOPER_PROFILE_IDS).toBe(
      "profile:developer-one,developer@example.com",
    );
    expect(environment.HELIX_PRIVATE_COMPANION_C3_WORKSPACE_ROOT).toBe(
      "C:\\acceptance\\canonical-workspace",
    );
    expect(environment.HELIX_LOCAL_PROFILE_PASSWORD_HASH).toBeUndefined();
    expect(environment.HELIX_PRIVATE_ENVIRONMENT_HOME).toBe("1");
    expect(environment.HELIX_LOCAL_PROFILE_PASSWORD).toBeUndefined();
  });

  it("pins local state beneath Electron userData with bounded deferred telemetry persistence", () => {
    const userDataPath = path.resolve("C:\\Users\\person\\CasimirBot");
    const environment = buildDesktopServiceEnvironment({
      processEnv: {},
      userDataPath,
      serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      deviceId: TEST_DEVICE_ID,
    });
    const databasePath = environment.HELIX_LOCAL_DB_PATH!;
    const relative = path.relative(userDataPath, databasePath);

    expect(relative).toBe(DESKTOP_LOCAL_DATABASE_RELATIVE_PATH);
    expect(relative.startsWith("..")).toBe(false);
    expect(path.isAbsolute(relative)).toBe(false);
    expect(environment.HELIX_LOCAL_PG_MEM_PERSIST).toBe("1");
    // The committed desktop configuration coalesces telemetry; authority writes
    // separately require a strict durability barrier before acknowledgement.
    expect(environment.HELIX_LOCAL_PG_MEM_WRITE_MODE).toBe("deferred");
    expect(environment.HELIX_LOCAL_PG_MEM_IDLE_FLUSH_MS).toBe("2500");
    expect(environment.HELIX_LOCAL_PG_MEM_MAX_FLUSH_MS).toBe("15000");
    expect(environment.HELIX_DESKTOP_MINECRAFT_PROFILE_STORE).toBe(
      path.join(userDataPath, "state", "local-minecraft-run-profiles.json"),
    );
    expect(environment.HELIX_DESKTOP_MINECRAFT_INTEGRATED_WORLD_STORE).toBe(
      path.join(userDataPath, "state", "local-minecraft-integrated-world-profiles.json"),
    );
    expect(environment.CASIMIR_SETUP_CONTRACT_JOURNAL_PATH).toBe(
      path.join(userDataPath, "state", "setup-contract-requests.json"),
    );
  });

  it("admits public OAuth verifier metadata without inheriting OAuth or admin secrets", () => {
    const environment = buildDesktopServiceEnvironment({
      processEnv: {
        SystemRoot: "C:\\Windows",
        HELIX_AGENT_OAUTH_ISSUER: "https://tenant.auth0.com/",
        HELIX_AGENT_OAUTH_AUDIENCE: "https://casimirbot.com/mcp",
        HELIX_AGENT_OAUTH_JWKS_URL:
          "https://tenant.auth0.com/.well-known/jwks.json",
        HELIX_AGENT_OAUTH_PROVIDER: "auth0",
        HELIX_AGENT_OAUTH_ALGORITHMS: "RS256",
        HELIX_AGENT_OAUTH_TENANT_CLAIM:
          "https://casimirbot.com/tenant_id",
        HELIX_AGENT_OAUTH_NATIVE_CLIENT_ID: "nativeClientId_123456",
        HELIX_AUTH0_P1_CLIENT_ID: "p1ClientId_123456",
        HELIX_AGENT_OAUTH_LINK_SCOPE: "openid profile",
        HELIX_SHARED_LIVE_ROOM_AUTHORITY_ORIGIN: "https://casimirbot.com",
        HELIX_SHARED_LIVE_ROOM_ACCESS_TOKEN: "must-not-flow",
        CASIMIR_PUBLIC_BASE_URL: "https://casimirbot.com",
        OPENAI_API_KEY: "must-not-flow",
        OPENAI_ADMIN_KEY: "must-not-flow",
        AUTH0_CLIENT_SECRET: "must-not-flow",
      },
      userDataPath: "C:\\Users\\test\\AppData\\Roaming\\CasimirBot",
      serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      deviceId: TEST_DEVICE_ID,
    });
    expect(environment).toMatchObject({
      HELIX_AGENT_OAUTH_ISSUER: "https://tenant.auth0.com/",
      HELIX_AGENT_OAUTH_AUDIENCE: "https://casimirbot.com/mcp",
      HELIX_AGENT_OAUTH_PROVIDER: "auth0",
      HELIX_AGENT_OAUTH_TENANT_CLAIM:
        "https://casimirbot.com/tenant_id",
      HELIX_AGENT_OAUTH_NATIVE_CLIENT_ID: "nativeClientId_123456",
      HELIX_AUTH0_P1_CLIENT_ID: "p1ClientId_123456",
      HELIX_AGENT_OAUTH_LINK_SCOPE: "openid profile",
      HELIX_SHARED_LIVE_ROOM_AUTHORITY_ORIGIN: "https://casimirbot.com",
      CASIMIR_PUBLIC_BASE_URL: "http://127.0.0.1:43121",
    });
    expect(environment).not.toHaveProperty("OPENAI_API_KEY");
    expect(environment).not.toHaveProperty("OPENAI_ADMIN_KEY");
    expect(environment).not.toHaveProperty("AUTH0_CLIENT_SECRET");
    expect(environment).not.toHaveProperty("HELIX_SHARED_LIVE_ROOM_ACCESS_TOKEN");
  });

  it.each([
    ["nativeClientId_123456", undefined],
    ["short", undefined],
    ["invalid client id", undefined],
    [" p1ClientId_123456 ", "p1ClientId_123456"],
  ])("forwards only a distinct valid P1 public client ID (%s)", (configured, expected) => {
    const environment = buildDesktopServiceEnvironment({
      processEnv: {
        HELIX_AGENT_OAUTH_NATIVE_CLIENT_ID: "nativeClientId_123456",
        HELIX_AUTH0_P1_CLIENT_ID: configured,
      },
      userDataPath: "C:\\Users\\test\\AppData\\Roaming\\CasimirBot",
      serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      deviceId: TEST_DEVICE_ID,
    });
    expect(environment.HELIX_AUTH0_P1_CLIENT_ID).toBe(expected);
  });

  it("uses one exact OAuth-audience room authority for service and navigation", () => {
    expect(resolveDesktopRoomAuthority(" https://casimirbot.com/ ",
      "https://casimirbot.com/mcp")).toBe("https://casimirbot.com");
    for (const origin of ["https://other.example", "http://casimirbot.com",
      "https://casimirbot.com/rooms", "https://casimirbot.com?next=1",
      "https://user@casimirbot.com"]) {
      expect(resolveDesktopRoomAuthority(origin, "https://casimirbot.com/mcp")).toBeNull();
    }
    expect(resolveDesktopRoomAuthority("https://casimirbot.com", undefined)).toBeNull();
    const environment = buildDesktopServiceEnvironment({
      processEnv: { HELIX_AGENT_OAUTH_AUDIENCE: "https://casimirbot.com/mcp",
        HELIX_SHARED_LIVE_ROOM_AUTHORITY_ORIGIN: "https://other.example" },
      userDataPath: "C:\\Users\\test\\AppData\\Roaming\\CasimirBot",
      serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      deviceId: TEST_DEVICE_ID,
    });
    expect(environment.HELIX_SHARED_LIVE_ROOM_AUTHORITY_ORIGIN).toBeUndefined();
  });

  it("offers verified room opt-in only on packaged production releases without inheriting pilot grants", () => {
    const build = (releaseBuild = true, packagedBuild = true, origin = "https://casimirbot.com") =>
      buildDesktopServiceEnvironment({
        releaseBuild, packagedBuild, privateBuild: false,
        processEnv: {
          HELIX_AGENT_OAUTH_AUDIENCE: origin + "/mcp",
          HELIX_SHARED_LIVE_ROOM_AUTHORITY_ORIGIN: origin,
          HELIX_PRIVATE_ROOMS_PROFILE_IDS: "private",
          HELIX_PRIVATE_ROOM_SOURCE_PROFILE_IDS: "private",
          HELIX_PUBLIC_ROOMS_EXPERIMENT: "1",
        },
        userDataPath: "C:/Users/test/AppData/Roaming/CasimirBot",
        serviceOrigin: "http://127.0.0.1:43121",
        providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
        mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
        deviceId: TEST_DEVICE_ID,
      });
    const signed = build();
    expect(signed.HELIX_VERIFIED_USER_ROOMS_EXPERIMENT).toBe("1");
    expect(signed.HELIX_PUBLIC_ROOMS_EXPERIMENT).toBeUndefined();
    expect(signed.HELIX_PRIVATE_ROOMS_PROFILE_IDS).toBeUndefined();
    expect(signed.HELIX_PRIVATE_ROOM_SOURCE_PROFILE_IDS).toBeUndefined();
    for (const other of [build(false), build(true, false), build(true, true, "https://other.example")])
      expect(other.HELIX_VERIFIED_USER_ROOMS_EXPERIMENT).toBeUndefined();
  });

  it.each([true, false])("keeps room pilot settings within a private package (%s)", privateBuild => {
    const environment = buildDesktopServiceEnvironment({
      processEnv: {
        HELIX_PRIVATE_ROOMS_PROFILE_IDS: "auth0:auth0|guide-test",
        HELIX_PRIVATE_ROOM_SOURCE_PROFILE_IDS: "auth0:auth0|guide-test",
        HELIX_VERIFIED_USER_ROOMS_EXPERIMENT: "1",
        HELIX_AGENT_OAUTH_AUDIENCE: "https://casimirbot.com/mcp",
        HELIX_SHARED_LIVE_ROOM_AUTHORITY_ORIGIN: "https://casimirbot.com",
      },
      privateBuild,
      userDataPath: "C:\\Users\\test\\AppData\\Roaming\\CasimirBot",
      serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      deviceId: TEST_DEVICE_ID,
    });
    expect(environment.HELIX_PRIVATE_ROOMS_PROFILE_IDS)
      .toBe(privateBuild ? "auth0:auth0|guide-test" : undefined);
    expect(environment.HELIX_PRIVATE_ROOM_SOURCE_PROFILE_IDS)
      .toBe(privateBuild ? "auth0:auth0|guide-test" : undefined);
    expect(environment.HELIX_VERIFIED_USER_ROOMS_EXPERIMENT)
      .toBe(privateBuild ? "1" : undefined);
    expect(environment.HELIX_SHARED_LIVE_ROOM_AUTHORITY_ORIGIN)
      .toBe("https://casimirbot.com");
  });

  it("pins OAuth discovery to the exact private desktop origin", () => {
    const environment = buildDesktopServiceEnvironment({
      processEnv: {
        CASIMIR_PUBLIC_BASE_URL: "https://stale-public-site.example",
      },
      userDataPath: "C:\\Users\\test\\AppData\\Roaming\\CasimirBot",
      serviceOrigin: "http://127.0.0.1:43121",
      providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
      mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
      deviceId: TEST_DEVICE_ID,
    });

    expect(environment.CASIMIR_PUBLIC_BASE_URL).toBe(
      "http://127.0.0.1:43121",
    );
    expect(() =>
      buildDesktopServiceEnvironment({
        processEnv: {},
        userDataPath: "C:\\Users\\test\\AppData\\Roaming\\CasimirBot",
        serviceOrigin: "https://casimirbot.com",
        providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
        mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
        deviceId: TEST_DEVICE_ID,
      }),
    ).toThrow(/exact HTTP 127\.0\.0\.1 origin/);
  });

  it("rejects an empty per-user data root", () => {
    expect(() =>
      buildDesktopServiceEnvironment({
        processEnv: {},
        userDataPath: "  ",
        serviceOrigin: "http://127.0.0.1:43121",
        providerCredentialBroker: TEST_PROVIDER_CREDENTIAL_BROKER,
        mcpTransitionBroker: TEST_MCP_TRANSITION_BROKER,
        deviceId: TEST_DEVICE_ID,
      }),
    ).toThrow(/userData path is required/);
  });

  it("accepts only absolute local-drive user-data overrides", () => {
    expect(resolveDesktopUserDataOverride("  ")).toBeNull();
    expect(
      resolveDesktopUserDataOverride("C:\\Temp\\casimir-profile\\..\\profile"),
    ).toBe("C:\\Temp\\profile");
    expect(() => resolveDesktopUserDataOverride("relative\\profile")).toThrow(
      /absolute local Windows drive path/,
    );
    expect(() =>
      resolveDesktopUserDataOverride("\\\\server\\share\\profile"),
    ).toThrow(/absolute local Windows drive path/);
  });
});
