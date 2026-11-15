import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMcpTunnelEnvironment,
  DesktopMcpTunnelController,
  hasRepeatedControlPlaneTokenInvalidation,
  parseMcpTunnelCredentials,
  projectMcpTunnelProbeState,
  signedPeExecutableContentSha256,
  type SecureStoragePort,
} from "../apps/desktop/src/mcp-tunnel";
import {
  parseDesktopMcpTunnelStartRequest,
  parseDesktopMcpTunnelState,
  type DesktopMcpTunnelScope,
} from "../shared/desktop-mcp-tunnel";

const roots: string[] = [];
const validCredentials = {
  tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
  runtimeApiKey: "sk-runtime_test_0123456789abcdef",
};
const profileVaultPath = (root: string, profileId: string) =>
  path.join(root, "mcp-tunnel", "profiles",
    `${createHash("sha256").update(profileId).digest("hex")}.dpapi`);

const fakeStorage: SecureStoragePort = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(`encrypted:${value}`, "utf16le"),
  decryptString: (value) => {
    const decoded = value.toString("utf16le");
    if (!decoded.startsWith("encrypted:")) throw new Error("invalid ciphertext");
    return decoded.slice("encrypted:".length);
  },
};

const makeController = async (options?: {
  stableMcpRoute?: boolean;
  routeScope?: (scope: DesktopMcpTunnelScope) => Promise<void> | void;
  onUnexpectedExit?: (event: Readonly<{
    accountSessionId: string;
    previousScope: DesktopMcpTunnelScope;
    reason: "process_exit" | "health_failed" | "account_unavailable";
  }>) => void;
}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "casimir-mcp-tunnel-"));
  roots.push(root);
  const binaryPath = path.join(root, "tunnel-client.exe");
  const bytes = Buffer.from("verified tunnel binary fixture");
  await writeFile(binaryPath, bytes);
  let account: { profileId: string; accountType: "developer" | "user" } = {
    profileId: "profile:fixture-owner", accountType: "developer",
  };
  let accountLookupError = false;
  const controllerOptions = {
    binaryPath,
    expectedBinarySha256: createHash("sha256").update(bytes).digest("hex"),
    binaryVersion: "test",
    userDataPath: root,
    runtimeOrigin: "http://127.0.0.1:43123",
    desktopSessionSecret: "desktop-secret-that-never-leaves-the-child-environment",
    storage: fakeStorage,
    resolveAccountForSession: async () => {
      if (accountLookupError) throw new Error("account_store_temporarily_unavailable");
      return account;
    },
    ...options,
  };
  return {
    root,
    setAccount: (next: typeof account) => { account = next; },
    setAccountLookupError: (next: boolean) => { accountLookupError = next; },
    controller: new DesktopMcpTunnelController(controllerOptions),
    restartController: () => new DesktopMcpTunnelController(controllerOptions),
  };
};

describe("desktop Secure MCP Tunnel boundary", () => {
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((root) => {
        if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) ||
            !path.basename(root).startsWith("casimir-mcp-tunnel-")) throw new Error("cleanup_scope_invalid");
        return rm(root, { recursive: true, force: true });
      }),
    );
  });

  it("degrades aggregate readiness after repeated invalidated control-plane polls while retaining local health", async () => {
    const { root } = await makeController();
    const logPath = path.join(root, "current-run.log");
    const invalidated = JSON.stringify({
      component: "controlplane", status_code: 401, error_code: "token_invalidated",
    });
    const recovered = JSON.stringify({ component: "controlplane", status_code: 200 });
    expect(hasRepeatedControlPlaneTokenInvalidation(logPath)).toBe(false);
    await writeFile(logPath, `${JSON.stringify({ component: "local", status_code: 401, error_code: "token_invalidated" })}\n`);
    expect(hasRepeatedControlPlaneTokenInvalidation(logPath)).toBe(false);
    await writeFile(logPath, `${invalidated}\n${invalidated}\n`);
    expect(hasRepeatedControlPlaneTokenInvalidation(logPath)).toBe(false);
    await writeFile(logPath, `${invalidated}\n${invalidated}\n${invalidated}\n`);
    expect(hasRepeatedControlPlaneTokenInvalidation(logPath)).toBe(true);
    expect(projectMcpTunnelProbeState({
      healthy: true, localReady: true, controlPlaneAuthInvalidated: true,
    })).toEqual({
      status: "degraded", healthy: true, ready: false,
      failureCode: "control_plane_auth_invalidated",
    });
    await writeFile(logPath, `${invalidated}\n${invalidated}\n${invalidated}\n${recovered}\n`);
    expect(hasRepeatedControlPlaneTokenInvalidation(logPath)).toBe(false);
    expect(projectMcpTunnelProbeState({
      healthy: true, localReady: true, controlPlaneAuthInvalidated: false,
    })).toEqual({ status: "ready", healthy: true, ready: true, failureCode: null });
    expect(projectMcpTunnelProbeState({
      healthy: false, localReady: true, controlPlaneAuthInvalidated: true,
    })).toEqual({ status: "degraded", healthy: false, ready: false, failureCode: "health_failed" });
  });

  it("admits only the exact tunnel ID and restricted runtime-key shape", () => {
    expect(parseMcpTunnelCredentials(validCredentials)).toEqual(validCredentials);
    expect(() =>
      parseMcpTunnelCredentials({ ...validCredentials, tunnelId: "organization-secret" }),
    ).toThrow();
    expect(() =>
      parseMcpTunnelCredentials({ ...validCredentials, runtimeApiKey: "admin key" }),
    ).toThrow();
    expect(() =>
      parseMcpTunnelCredentials({ ...validCredentials, extra: "not admitted" }),
    ).toThrow();
  });

  it("builds a narrow child environment without ambient OpenAI, database, proxy, or Node secrets", () => {
    const environment = buildMcpTunnelEnvironment({
      processEnv: {
        SystemRoot: "C:\\Windows",
        TEMP: "C:\\Temp",
        PATH: "untrusted-path",
        OPENAI_API_KEY: "ambient-openai-secret",
        OPENAI_ADMIN_KEY: "ambient-admin-secret",
        DATABASE_URL: "database-secret",
        NODE_OPTIONS: "--inspect",
        HTTPS_PROXY: "http://user:password@proxy.invalid",
        HELIX_AGENT_OAUTH_ISSUER: "https://tenant.example.auth0.com/",
      },
      credentials: validCredentials,
      runtimeOrigin: "http://127.0.0.1:43123",
      desktopSessionSecret: "desktop-session-secret",
      accountSessionId: "account_session:fixture-owner",
      healthUrlFile: "C:\\state\\health.url",
    });

    expect(environment).toMatchObject({
      SystemRoot: "C:\\Windows",
      CONTROL_PLANE_TUNNEL_ID: validCredentials.tunnelId,
      CONTROL_PLANE_API_KEY: validCredentials.runtimeApiKey,
      MCP_SERVER_URL:
        "http://127.0.0.1:43123/mcp/local-supervisor-coordination",
      MCP_EXTRA_HEADERS:
        "X-Casimir-Desktop-Session: env:CASIMIR_TUNNEL_DESKTOP_SESSION_SECRET, x-casimir-desktop-account-session: env:CASIMIR_TUNNEL_ACCOUNT_SESSION_ID",
      MCP_DISCOVERY_EXTRA_HEADERS:
        "X-Casimir-Desktop-Session: env:CASIMIR_TUNNEL_DESKTOP_SESSION_SECRET, x-casimir-desktop-account-session: env:CASIMIR_TUNNEL_ACCOUNT_SESSION_ID",
      CASIMIR_TUNNEL_ACCOUNT_SESSION_ID: "account_session:fixture-owner",
      HEALTH_LISTEN_ADDR: "127.0.0.1:0",
      LOG_FILE: "C:\\state\\health.url.log",
      ALLOW_REMOTE_UI: "false",
      HARPOON_TARGETS:
        "label=oauth-auth-server-metadata-0,url=https://tenant.example.auth0.com/.well-known/oauth-authorization-server,desc=OAuth authorization server metadata;label=oauth-registration-endpoint-0,url=https://tenant.example.auth0.com/oidc/register,desc=OAuth dynamic client registration",
      HARPOON_ALLOW_PLAINTEXT_HTTP: "true",
      HARPOON_HOSTS_INCLUDE_LOOPBACK: "true",
    });
    expect(environment).not.toHaveProperty("HARPOON_HOSTS_INCLUDE_PRIVATE");
    for (const excluded of [
      "PATH",
      "OPENAI_API_KEY",
      "OPENAI_ADMIN_KEY",
      "DATABASE_URL",
      "NODE_OPTIONS",
      "HTTPS_PROXY",
    ]) {
      expect(environment).not.toHaveProperty(excluded);
    }
    expect(environment).not.toHaveProperty("HELIX_AGENT_OAUTH_ISSUER");
  });

  it("selects full Helix MCP only for the exact explicit start scope", () => {
    expect(parseDesktopMcpTunnelStartRequest(undefined)).toEqual({
      scope: "local_supervisor_coordination_and_device_check",
    });
    expect(
      parseDesktopMcpTunnelStartRequest({ scope: "full_helix_agent" }),
    ).toEqual({ scope: "full_helix_agent" });
    expect(parseDesktopMcpTunnelStartRequest({ scope: "full_helix_agent", extra: true }))
      .toBeNull();
    expect(parseDesktopMcpTunnelStartRequest({ scope: "arbitrary" })).toBeNull();

    const environment = buildMcpTunnelEnvironment({
      processEnv: {},
      credentials: validCredentials,
      runtimeOrigin: "http://127.0.0.1:43123",
      desktopSessionSecret: "desktop-session-secret",
      accountSessionId: "account_session:fixture-owner",
      healthUrlFile: "C:\\state\\health.url",
      scope: "full_helix_agent",
    });
    expect(environment.MCP_SERVER_URL).toBe("http://127.0.0.1:43123/mcp");
    expect(environment.MCP_EXTRA_HEADERS).toBe(
      "X-Casimir-Desktop-Session: env:CASIMIR_TUNNEL_DESKTOP_SESSION_SECRET, x-casimir-desktop-account-session: env:CASIMIR_TUNNEL_ACCOUNT_SESSION_ID",
    );

    const stableEnvironment = buildMcpTunnelEnvironment({
      processEnv: {},
      credentials: validCredentials,
      runtimeOrigin: "http://127.0.0.1:43124",
      desktopSessionSecret: "desktop-session-secret",
      accountSessionId: "account_session:fixture-owner",
      healthUrlFile: "C:\\state\\stable-health.url",
      scope: "local_supervisor_coordination_and_device_check",
      stableMcpRoute: true,
    });
    expect(stableEnvironment.MCP_SERVER_URL).toBe(
      "http://127.0.0.1:43124/mcp",
    );
  });

  it("admits only exact HTTPS OAuth metadata and registration targets", () => {
    const build = (issuer: string) =>
      buildMcpTunnelEnvironment({
        processEnv: { HELIX_AGENT_OAUTH_ISSUER: issuer },
        credentials: validCredentials,
        runtimeOrigin: "http://127.0.0.1:43123",
        desktopSessionSecret: "desktop-session-secret",
        accountSessionId: "account_session:fixture-owner",
        healthUrlFile: "C:\\state\\health.url",
      });

    expect(build("https://login.customer.example/oauth/").HARPOON_TARGETS)
      .toBe(
        "label=oauth-auth-server-metadata-0,url=https://login.customer.example/.well-known/oauth-authorization-server/oauth,desc=OAuth authorization server metadata;label=oauth-registration-endpoint-0,url=https://login.customer.example/oidc/register,desc=OAuth dynamic client registration",
      );
    expect(build("https://login.customer.example/oauth/")).toMatchObject({
      HARPOON_ALLOW_PLAINTEXT_HTTP: "true",
      HARPOON_HOSTS_INCLUDE_LOOPBACK: "true",
    });
    for (const invalid of [
      "http://login.customer.example/",
      "https://localhost/",
      "https://127.0.0.1/",
      "https://com/",
      "https://user:password@login.customer.example/",
      "https://login.customer.example/?redirect=elsewhere",
      "not-a-url",
    ]) {
      const environment = build(invalid);
      expect(environment).not.toHaveProperty("HARPOON_TARGETS");
      expect(environment).not.toHaveProperty("HARPOON_ALLOW_PLAINTEXT_HTTP");
      expect(environment).not.toHaveProperty("HARPOON_HOSTS_INCLUDE_LOOPBACK");
    }
  });

  it("stores credentials only through the OS-bound vault and never projects them into state", async () => {
    const { root, controller } = await makeController();
    expect(controller.getState()).toMatchObject({
      status: "unconfigured",
      configured: false,
      vaultAvailable: true,
      binaryVersion: "test",
    });
    const state = controller.configure(validCredentials, "profile:fixture-owner");
    expect(parseDesktopMcpTunnelState(state)).toEqual(state);
    expect(parseDesktopMcpTunnelState({
      ...state,
      recovery: { ...state.recovery, attemptCount: 4, maxAttempts: 3 },
    })).toBeNull();
    expect(parseDesktopMcpTunnelState({
      ...state,
      schemaVersion: "casimir_desktop_mcp_tunnel/3",
    })).toBeNull();
    expect(state).toMatchObject({ status: "stopped", configured: true });
    expect(state.scope).toBe(
      "local_supervisor_coordination_and_device_check",
    );
    expect(JSON.stringify(state)).not.toContain(validCredentials.tunnelId);
    expect(JSON.stringify(state)).not.toContain(validCredentials.runtimeApiKey);

    const vault = await readFile(
      profileVaultPath(root, "profile:fixture-owner"),
    );
    expect(vault.toString("utf8")).not.toContain(validCredentials.runtimeApiKey);
    expect(JSON.parse(fakeStorage.decryptString(vault))).toMatchObject({
      schemaVersion: "casimir_desktop_mcp_tunnel_credentials/2",
      ownerProfileId: "profile:fixture-owner",
    });

    const cleared = await controller.clearForAccountSession("account_session:fixture-owner");
    expect(cleared).toMatchObject({ status: "unconfigured", configured: false });
  });

  it("clearing another account does not erase the configured owner's credential", async () => {
    const { root, controller, setAccount } = await makeController();
    controller.configure(validCredentials, "profile:fixture-owner");
    const ownerVault = profileVaultPath(root, "profile:fixture-owner");
    const before = await readFile(ownerVault);
    setAccount({ profileId: "profile:another-developer", accountType: "developer" });
    expect(await controller.clearForAccountSession("account_session:other-owner"))
      .toMatchObject({ configured: false, status: "unconfigured" });
    expect(await readFile(ownerVault)).toEqual(before);
    expect(controller.getState()).toMatchObject({ configured: true, status: "stopped" });
  });

  it("projects another profile's tunnel as unconfigured without changing its vault", async () => {
    const { root, controller } = await makeController();
    controller.configure(validCredentials, "profile:fixture-owner");
    const vaultPath = profileVaultPath(root, "profile:fixture-owner");
    const before = await readFile(vaultPath);
    expect(controller.getStateForAccount({
      profileId: "profile:fixture-owner", accountType: "developer",
    })).toMatchObject({ configured: true, status: "stopped" });
    for (const account of [
      { profileId: "profile:another-owner", accountType: "developer" as const },
      { profileId: "profile:another-owner", accountType: "user" as const },
      null,
    ]) {
      const state = controller.getStateForAccount(account);
      expect(parseDesktopMcpTunnelState(state)).toEqual(state);
      expect(state).toMatchObject({ configured: false, status: "unconfigured",
        processRunning: false, ready: false, adminUiAvailable: false });
    }
    expect(await readFile(vaultPath)).toEqual(before);
    expect(controller.getState()).toMatchObject({ configured: true, status: "stopped" });
  });

  it("stores a second profile separately without replacing the first credential", async () => {
    const { root, controller } = await makeController();
    controller.configure(validCredentials, "profile:fixture-owner");
    const vaultPath = profileVaultPath(root, "profile:fixture-owner");
    const before = await readFile(vaultPath);
    expect(controller.configure({
      ...validCredentials,
      tunnelId: "tunnel_ffffffffffffffffffffffffffffffff",
    }, "profile:another-developer")).toMatchObject({ configured: true });
    expect(await readFile(vaultPath)).toEqual(before);
    expect(JSON.parse(fakeStorage.decryptString(await readFile(
      profileVaultPath(root, "profile:another-developer"),
    ))).ownerProfileId).toBe("profile:another-developer");
    expect(controller.getState()).toMatchObject({ configured: true, status: "stopped" });
  });

  it("rediscovers each profile vault after restart and clears only the selected profile", async () => {
    const { root, controller, restartController, setAccount } = await makeController();
    controller.configure(validCredentials, "profile:fixture-owner");
    controller.configure({
      ...validCredentials,
      tunnelId: "tunnel_ffffffffffffffffffffffffffffffff",
    }, "profile:another-developer");
    const fresh = restartController();
    expect(fresh.getState()).toMatchObject({ configured: false, status: "unconfigured" });
    for (const profileId of ["profile:fixture-owner", "profile:another-developer"]) {
      expect(fresh.getStateForAccount({ profileId, accountType: "developer" }))
        .toMatchObject({ configured: true, status: "stopped" });
    }
    setAccount({ profileId: "profile:fixture-owner", accountType: "developer" });
    expect(await fresh.clearForAccountSession("account_session:fixture-owner"))
      .toMatchObject({ configured: false, status: "unconfigured" });
    await expect(readFile(profileVaultPath(root, "profile:fixture-owner")))
      .rejects.toMatchObject({ code: "ENOENT" });
    expect(fresh.getStateForAccount({
      profileId: "profile:another-developer", accountType: "developer",
    })).toMatchObject({ configured: true, status: "stopped" });
    expect(await readFile(profileVaultPath(root, "profile:another-developer")))
      .toBeTruthy();
  });

  it("does not clear a legacy vault while clearing a profile-scoped credential", async () => {
    const { root, controller } = await makeController();
    controller.configure(validCredentials, "profile:fixture-owner");
    const legacyPath = path.join(root, "mcp-tunnel", "credentials.dpapi");
    const legacyBytes = fakeStorage.encryptString(JSON.stringify({
      schemaVersion: "casimir_desktop_mcp_tunnel_credentials/1",
      ...validCredentials,
    }));
    await writeFile(legacyPath, legacyBytes);
    await controller.clearForAccountSession("account_session:fixture-owner");
    expect(await readFile(legacyPath)).toEqual(legacyBytes);
    await expect(readFile(profileVaultPath(root, "profile:fixture-owner")))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("can clear a profile vault without reading an unrelated corrupt legacy vault", async () => {
    const { root, controller } = await makeController();
    controller.configure(validCredentials, "profile:fixture-owner");
    const legacyPath = path.join(root, "mcp-tunnel", "credentials.dpapi");
    await writeFile(legacyPath, "unreadable legacy fixture");
    await controller.clearForAccountSession("account_session:fixture-owner");
    expect(await readFile(legacyPath)).toEqual(Buffer.from("unreadable legacy fixture"));
  });
  it("does not revive legacy credentials for a cleared profile after reopening", async () => {
    const { root, controller, restartController } = await makeController();
    const owner = { profileId: "profile:fixture-owner", accountType: "developer" as const };
    controller.configure(validCredentials, owner.profileId);
    const legacyPath = path.join(root, "mcp-tunnel", "credentials.dpapi");
    const legacyBytes = fakeStorage.encryptString(JSON.stringify({
      schemaVersion: "casimir_desktop_mcp_tunnel_credentials/1", ...validCredentials,
    }));
    await writeFile(legacyPath, legacyBytes);
    await controller.clearForAccountSession("account_session:fixture-owner");
    expect(controller.getStateForAccount(owner)).toMatchObject({ configured: false });
    const fresh = restartController();
    expect(fresh.getStateForAccount(owner)).toMatchObject({ configured: false });
    await expect(fresh.start("account_session:fixture-owner"))
      .rejects.toThrow("Tunnel credentials were cleared for this account profile");
    await fresh.clearForAccountSession("account_session:fixture-owner");
    expect(await readFile(legacyPath)).toEqual(legacyBytes);
    expect(fresh.getStateForAccount({ ...owner, profileId: "profile:another-developer" }))
      .toMatchObject({ configured: true });
    fresh.configure(validCredentials, owner.profileId);
    expect(fresh.getStateForAccount(owner)).toMatchObject({ configured: true });
  });

  it("rejects a profile vault with a mismatched encrypted owner", async () => {
    const { root, controller, setAccount } = await makeController();
    const ownerPath = profileVaultPath(root, "profile:fixture-owner");
    await mkdir(path.dirname(ownerPath), { recursive: true });
    const mismatchedBytes = fakeStorage.encryptString(JSON.stringify({
      schemaVersion: "casimir_desktop_mcp_tunnel_credentials/2",
      ownerProfileId: "profile:another-owner",
      ...validCredentials,
    }));
    await writeFile(ownerPath, mismatchedBytes);
    expect(controller.getStateForAccount({
      profileId: "profile:fixture-owner", accountType: "developer",
    })).toMatchObject({ status: "unconfigured", configured: false });
    await expect(controller.start("account_session:fixture-owner"))
      .rejects.toThrow("Tunnel credentials belong to a different account profile");
    setAccount({ profileId: "profile:fixture-owner", accountType: "developer" });
    await expect(controller.clearForAccountSession("account_session:fixture-owner"))
      .rejects.toThrow("Tunnel credential owner is invalid");
    expect(await readFile(ownerPath)).toEqual(mismatchedBytes);
  });

  it("allows the configured owner to rotate a stopped credential", async () => {
    const { root, controller } = await makeController();
    controller.configure(validCredentials, "profile:fixture-owner");
    const replacement = {
      ...validCredentials,
      tunnelId: "tunnel_ffffffffffffffffffffffffffffffff",
    };
    expect(controller.configure(replacement, "profile:fixture-owner"))
      .toMatchObject({ configured: true, status: "stopped" });
    const vault = await readFile(profileVaultPath(root, "profile:fixture-owner"));
    expect(JSON.parse(fakeStorage.decryptString(vault))).toMatchObject({
      ownerProfileId: "profile:fixture-owner",
      tunnelId: replacement.tunnelId,
    });
  });

  it("lets an ordinary owner stop and clear only their own profile vault", async () => {
    const { root, controller, setAccount } = await makeController();
    controller.configure(validCredentials, "profile:fixture-owner");
    setAccount({ profileId: "profile:fixture-owner", accountType: "user" });
    expect(await controller.stopForAccountSession("account_session:fixture-owner"))
      .toMatchObject({ status: "stopped", configured: true });
    expect(await controller.clearForAccountSession("account_session:fixture-owner"))
      .toMatchObject({ status: "unconfigured", configured: false });
    await expect(readFile(profileVaultPath(root, "profile:fixture-owner")))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not let an ordinary account clear another profile's vault", async () => {
    const { root, controller, setAccount } = await makeController();
    controller.configure(validCredentials, "profile:fixture-owner");
    const ownerPath = profileVaultPath(root, "profile:fixture-owner");
    const before = await readFile(ownerPath);
    setAccount({ profileId: "profile:another-owner", accountType: "user" });
    expect(await controller.clearForAccountSession("account_session:other-owner"))
      .toMatchObject({ status: "unconfigured", configured: false });
    expect(await readFile(ownerPath)).toEqual(before);
  });

  it("keeps the vault when the owner changes during Clear and fences replacement", async () => {
    const { root, controller, setAccount } = await makeController();
    controller.configure(validCredentials, "profile:fixture-owner");
    let releaseStop!: () => void;
    let enteredStop!: () => void;
    const stopEntered = new Promise<void>((resolve) => { enteredStop = resolve; });
    const pendingStop = new Promise<void>((resolve) => { releaseStop = resolve; });
    const stop = controller.stop.bind(controller);
    controller.stop = async () => {
      enteredStop();
      await pendingStop;
      return stop();
    };
    const clearing = controller.clearForAccountSession("account_session:fixture-owner");
    await stopEntered;
    expect(() => controller.configure(validCredentials, "profile:another-owner"))
      .toThrow("Tunnel credentials are being cleared");
    await expect(controller.start("account_session:fixture-owner"))
      .rejects.toThrow("Tunnel credentials are being cleared");
    setAccount({ profileId: "profile:another-owner", accountType: "developer" });
    releaseStop();
    await expect(clearing).rejects.toThrow("Tunnel account session changed before credential removal");
    expect(JSON.parse(fakeStorage.decryptString(await readFile(
      profileVaultPath(root, "profile:fixture-owner"),
    ))).ownerProfileId).toBe("profile:fixture-owner");
  });

  it("does not let another session stop a running owner's tunnel", async () => {
    const { controller } = await makeController();
    const running = controller as unknown as {
      child: { kill: () => void };
      activeAccountSessionId: string;
    };
    running.child = { kill: () => { throw new Error("wrong session stopped tunnel"); } };
    running.activeAccountSessionId = "account_session:fixture-owner";
    await expect(controller.stopForAccountSession("account_session:other-owner"))
      .rejects.toThrow("Tunnel account session changed before stop");
    expect(running.activeAccountSessionId).toBe("account_session:fixture-owner");
    running.child = null as never;
  });

  it("rejects a full-scope promotion if the account loses developer access mid-transition", async () => {
    let releaseRoute!: () => void;
    let enteredRoute!: () => void;
    const routeEntered = new Promise<void>((resolve) => { enteredRoute = resolve; });
    const routePending = new Promise<void>((resolve) => { releaseRoute = resolve; });
    const routeScope = vi.fn(async (scope: DesktopMcpTunnelScope) => {
      if (scope === "full_helix_agent") {
        enteredRoute();
        await routePending;
      }
    });
    const { controller, setAccount } = await makeController({
      stableMcpRoute: true, routeScope,
    });
    controller.configure(validCredentials, "profile:fixture-owner");
    const running = controller as unknown as {
      child: object | null;
      activeAccountSessionId: string | null;
      state: ReturnType<DesktopMcpTunnelController["getState"]>;
    };
    running.child = {};
    running.activeAccountSessionId = "account_session:fixture-owner";
    running.state = { ...controller.getState(), status: "ready",
      processRunning: true, ready: true, healthy: true };
    const stop = vi.fn(async () => {
      running.child = null;
      running.activeAccountSessionId = null;
      return controller.getState();
    });
    controller.stop = stop;
    const pending = controller.switchScope(
      "account_session:fixture-owner", "full_helix_agent",
    );
    await routeEntered;
    setAccount({ profileId: "profile:fixture-owner", accountType: "user" });
    releaseRoute();
    await expect(pending).rejects.toThrow(
      "Tunnel account session changed before scope transition",
    );
    expect(stop).toHaveBeenCalledOnce();
    expect(routeScope).toHaveBeenLastCalledWith(
      "local_supervisor_coordination_and_device_check",
    );
  });

  it("cancels a pending process launch when Stop wins the race", async () => {
    let releaseRoute!: () => void;
    let enteredRoute!: () => void;
    const routeEntered = new Promise<void>((resolve) => { enteredRoute = resolve; });
    const routePending = new Promise<void>((resolve) => { releaseRoute = resolve; });
    const routeScope = vi.fn(async (scope: DesktopMcpTunnelScope) => {
      if (scope === "full_helix_agent") {
        enteredRoute();
        await routePending;
      }
    });
    const { controller } = await makeController({ routeScope });
    controller.configure(validCredentials, "profile:fixture-owner");
    const pending = controller.start("account_session:fixture-owner", "full_helix_agent");
    await routeEntered;
    await expect(controller.start("account_session:fixture-owner"))
      .rejects.toThrow("Tunnel start is in progress");
    expect(() => controller.configure(validCredentials, "profile:another-owner"))
      .toThrow("Tunnel start is in progress");
    await expect(controller.clearForAccountSession("account_session:fixture-owner"))
      .rejects.toThrow("Tunnel start is in progress");
    await expect(controller.stopForAccountSession("account_session:other-owner"))
      .rejects.toThrow("Tunnel account session changed before stop");
    await controller.stopForAccountSession("account_session:fixture-owner");
    releaseRoute();
    await expect(pending).rejects.toThrow("Tunnel start was stopped before process launch");
    expect(controller.getState()).toMatchObject({ status: "stopped", processRunning: false });
    expect(routeScope).toHaveBeenLastCalledWith(
      "local_supervisor_coordination_and_device_check",
    );
  });

  it("rechecks the owner before a pending process launch", async () => {
    let releaseRoute!: () => void;
    let enteredRoute!: () => void;
    const routeEntered = new Promise<void>((resolve) => { enteredRoute = resolve; });
    const routePending = new Promise<void>((resolve) => { releaseRoute = resolve; });
    const routeScope = vi.fn(async (scope: DesktopMcpTunnelScope) => {
      if (scope === "full_helix_agent") {
        enteredRoute();
        await routePending;
      }
    });
    const { controller, setAccount } = await makeController({ routeScope });
    controller.configure(validCredentials, "profile:fixture-owner");
    const pending = controller.start("account_session:fixture-owner", "full_helix_agent");
    await routeEntered;
    setAccount({ profileId: "profile:another-owner", accountType: "developer" });
    releaseRoute();
    await expect(pending).rejects.toThrow("Tunnel account session changed before process start");
    expect(controller.getState()).toMatchObject({ status: "stopped", processRunning: false });
    expect(routeScope).toHaveBeenLastCalledWith(
      "local_supervisor_coordination_and_device_check",
    );
  });

  it("stops an active tunnel when its account owner or full-scope role changes", async () => {
    const { controller, setAccount } = await makeController();
    controller.configure(validCredentials, "profile:fixture-owner");
    const running = controller as unknown as {
      child: object | null;
      activeAccountSessionId: string | null;
      activeScope: "full_helix_agent" | "local_supervisor_coordination_and_device_check";
    };
    let stops = 0;
    controller.stop = async () => {
      stops += 1;
      running.child = null;
      running.activeAccountSessionId = null;
      return controller.getState();
    };
    running.child = {};
    running.activeAccountSessionId = "account_session:fixture-owner";
    running.activeScope = "full_helix_agent";
    expect(await controller.revalidateActiveAccount()).toBe(true);
    expect(stops).toBe(0);

    setAccount({ profileId: "profile:fixture-owner", accountType: "user" });
    expect(await controller.revalidateActiveAccount()).toBe(false);
    expect(stops).toBe(1);

    running.child = {};
    running.activeAccountSessionId = "account_session:fixture-owner";
    running.activeScope = "local_supervisor_coordination_and_device_check";
    expect(await controller.revalidateActiveAccount()).toBe(true);
    setAccount({ profileId: "profile:another-owner", accountType: "developer" });
    expect(await controller.revalidateActiveAccount()).toBe(false);
    expect(stops).toBe(2);

    running.child = {};
    running.activeAccountSessionId = "account_session:fixture-owner";
    expect(await controller.revalidateActiveAccount({
      sessionId: "account_session:another-owner",
      profileId: "profile:fixture-owner",
      accountType: "developer",
    })).toBe(false);
    expect(stops).toBe(3);

    running.child = {};
    running.activeAccountSessionId = "account_session:fixture-owner";
    expect(await controller.revalidateActiveAccount(null)).toBe(false);
    expect(stops).toBe(4);
  });

  it("stops on a transient account lookup failure and requests only bounded recovery", async () => {
    const onUnexpectedExit = vi.fn();
    const { controller, setAccountLookupError, setAccount } = await makeController({ onUnexpectedExit });
    controller.configure(validCredentials, "profile:fixture-owner");
    const running = controller as unknown as {
      child: object | null;
      activeAccountSessionId: string | null;
      activeScope: DesktopMcpTunnelScope;
    };
    const stop = vi.spyOn(controller, "stop").mockImplementation(async () => {
      running.child = null;
      running.activeAccountSessionId = null;
      return controller.getState();
    });
    running.child = {};
    running.activeAccountSessionId = "account_session:fixture-owner";
    running.activeScope = "full_helix_agent";
    setAccountLookupError(true);
    expect(await controller.revalidateActiveAccount()).toBe(false);
    expect(stop).toHaveBeenCalledOnce();
    expect(onUnexpectedExit).toHaveBeenCalledWith({
      accountSessionId: "account_session:fixture-owner",
      previousScope: "full_helix_agent",
      reason: "account_unavailable",
    });

    onUnexpectedExit.mockClear();
    setAccountLookupError(false);
    // The main-window tunnel-state IPC passes null when its timed account
    // read fails, rather than letting resolveAccountForSession throw.
    running.child = {};
    running.activeAccountSessionId = "account_session:fixture-owner";
    running.activeScope = "full_helix_agent";
    expect(await controller.revalidateActiveAccount(null)).toBe(false);
    expect(onUnexpectedExit).toHaveBeenCalledWith({
      accountSessionId: "account_session:fixture-owner",
      previousScope: "full_helix_agent",
      reason: "account_unavailable",
    });

    onUnexpectedExit.mockClear();
    setAccount({ profileId: "profile:fixture-owner", accountType: "user" });
    running.child = {};
    running.activeAccountSessionId = "account_session:fixture-owner";
    running.activeScope = "full_helix_agent";
    expect(await controller.revalidateActiveAccount()).toBe(false);
    expect(onUnexpectedExit).not.toHaveBeenCalled();
  });

  it("revalidates the active owner on the periodic tunnel health tick", async () => {
    vi.useFakeTimers();
    try {
      const { controller, setAccount } = await makeController();
      controller.configure(validCredentials, "profile:fixture-owner");
      const running = controller as unknown as {
        child: object | null;
        activeAccountSessionId: string | null;
        startHealthMonitor: () => void;
        healthTimer: NodeJS.Timeout | null;
      };
      running.child = {};
      running.activeAccountSessionId = "account_session:fixture-owner";
      let stops = 0;
      controller.stop = async () => {
        stops += 1;
        if (running.healthTimer) clearInterval(running.healthTimer);
        running.healthTimer = null;
        running.child = null;
        running.activeAccountSessionId = null;
        return controller.getState();
      };
      setAccount({ profileId: "profile:another-owner", accountType: "developer" });
      running.startHealthMonitor();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(stops).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a different profile without its own configured tunnel", async () => {
    const { controller, setAccount } = await makeController();
    controller.configure(validCredentials, "profile:fixture-owner");
    setAccount({ profileId: "profile:another-owner", accountType: "user" });
    await expect(controller.start("account_session:other-owner"))
      .rejects.toThrow("Configure the tunnel first");
    expect(controller.getState()).toMatchObject({ processRunning: false, status: "stopped" });
  });

  it("keeps legacy unbound credentials unavailable to ordinary accounts", async () => {
    const { root } = await makeController();
    const vaultPath = path.join(root, "mcp-tunnel", "credentials.dpapi");
    await mkdir(path.dirname(vaultPath), { recursive: true });
    await writeFile(vaultPath, fakeStorage.encryptString(JSON.stringify({
      schemaVersion: "casimir_desktop_mcp_tunnel_credentials/1",
      ...validCredentials,
    })));
    const bytes = Buffer.from("verified tunnel binary fixture");
    const controller = new DesktopMcpTunnelController({
      binaryPath: path.join(root, "tunnel-client.exe"),
      expectedBinarySha256: createHash("sha256").update(bytes).digest("hex"),
      binaryVersion: "test",
      userDataPath: root,
      runtimeOrigin: "http://127.0.0.1:43123",
      desktopSessionSecret: "desktop-secret-that-never-leaves-the-child-environment",
      storage: fakeStorage,
      resolveAccountForSession: async () => ({
        profileId: "profile:new-user", accountType: "user",
      }),
    });
    expect(controller.getState()).toMatchObject({ status: "stopped", configured: true });
    expect(controller.getStateForAccount({
      profileId: "profile:new-user", accountType: "user",
    })).toMatchObject({ status: "unconfigured", configured: false });
    expect(controller.getStateForAccount({
      profileId: "profile:retained-developer", accountType: "developer",
    })).toMatchObject({ status: "stopped", configured: true });
    const before = await readFile(vaultPath);
    await expect(controller.start("account_session:new-user"))
      .rejects.toThrow("Tunnel credentials belong to a different account profile");
    await expect(controller.clearForAccountSession("account_session:new-user"))
      .rejects.toThrow("Tunnel credentials belong to a different account profile");
    expect(await readFile(vaultPath)).toEqual(before);
  });

  it("fails closed when the bundled executable hash is wrong", async () => {
    const { root } = await makeController();
    const binaryPath = path.join(root, "tampered.exe");
    await writeFile(binaryPath, "tampered");
    const controller = new DesktopMcpTunnelController({
      binaryPath,
      expectedBinarySha256: "0".repeat(64),
      binaryVersion: "test",
      userDataPath: root,
      runtimeOrigin: "http://127.0.0.1:43123",
      desktopSessionSecret: "desktop-session-secret-long-enough",
      storage: fakeStorage,
      resolveAccountForSession: async () => ({
        profileId: "profile:fixture-owner", accountType: "developer",
      }),
    });
    expect(controller.getState()).toMatchObject({
      status: "blocked",
      failureCode: "binary_invalid",
      binaryVersion: null,
    });
  });

  it("accepts only the signed copy of the pinned executable content", async () => {
    const { root } = await makeController();
    const unsigned = Buffer.alloc(256);
    unsigned.write("MZ");
    unsigned.writeUInt32LE(64, 0x3c);
    unsigned.write("PE\0\0", 64, "binary");
    unsigned.writeUInt16LE(0xf0, 64 + 20);
    unsigned.writeUInt16LE(0x20b, 64 + 24);
    unsigned.writeUInt32LE(5, 64 + 24 + 108);
    const signed = Buffer.concat([unsigned, Buffer.alloc(16, 0x5a)]);
    signed.writeUInt32LE(1234, 64 + 24 + 64);
    signed.writeUInt32LE(unsigned.length, 64 + 24 + 112 + 8 * 4);
    signed.writeUInt32LE(16, 64 + 24 + 112 + 8 * 4 + 4);
    const expectedContent = createHash("sha256")
      .update(unsigned.subarray(0, 64 + 24 + 64))
      .update(unsigned.subarray(64 + 24 + 68, 64 + 24 + 112 + 8 * 4))
      .update(unsigned.subarray(64 + 24 + 112 + 8 * 4 + 8))
      .digest("hex");
    expect(signedPeExecutableContentSha256(signed, unsigned.length)).toBe(expectedContent);
    const binaryPath = path.join(root, "signed-tunnel.exe");
    await writeFile(binaryPath, signed);
    const options = {
      binaryPath,
      expectedBinarySha256: createHash("sha256").update(unsigned).digest("hex"),
      expectedBinaryContentSha256: expectedContent,
      expectedBinaryLength: unsigned.length,
      binaryVersion: "test",
      userDataPath: root,
      runtimeOrigin: "http://127.0.0.1:43123",
      desktopSessionSecret: "desktop-session-secret-long-enough",
      storage: fakeStorage,
      resolveAccountForSession: async () => ({
        profileId: "profile:fixture-owner", accountType: "user" as const,
      }),
    };
    expect(new DesktopMcpTunnelController(options).getState()).toMatchObject({
      status: "unconfigured", binaryVersion: "test", failureCode: null,
    });
    signed[245] ^= 1;
    await writeFile(binaryPath, signed);
    expect(new DesktopMcpTunnelController(options).getState()).toMatchObject({
      status: "blocked", failureCode: "binary_invalid",
    });
  });
});
