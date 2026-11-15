import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NativePrivateClockHost } from "../apps/desktop/src/environment-private-clock-host";
import { EnvironmentPackageInstallationStore } from "../apps/desktop/src/environment-package-installation";
import { EnvironmentClockError } from "../apps/desktop/src/environment-clock-supervisor";
import * as runtimeAccess from "../apps/desktop/src/environment-private-runtime-access";
import * as installAccess from "../apps/desktop/src/environment-private-access";

let root: string, host: NativePrivateClockHost | undefined;
const fixture = () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-26T12:00:00Z"));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "g16a-clock-budget-"));
  host = new NativePrivateClockHost({ userDataPath: root, deviceId: `desktop_device_${"b".repeat(22)}`,
    runtime: { executable: path.join(root, "unused-node.exe"), sha256: "a".repeat(64), helperPath: path.join(root, "unused-helper.exe"), helperSha256: "b".repeat(64) },
    preparedHelper: { path: path.join(root, "unused-prepared.exe"), sha256: "c".repeat(64) }, featureEnabled: () => true, runtimeEnabled: () => true,
    readAccount: () => new Promise(() => {}), readPolicy: async () => { throw Error("unexpected_policy_read"); },
    readRuntimePolicy: async () => { throw Error("unexpected_runtime_read"); }, selectArchive: async () => null });
  return host;
};
afterEach(async () => { await host?.close(); host = undefined; vi.restoreAllMocks(); vi.useRealTimers(); if (root) fs.rmdirSync(root); });
describe("complete native host preparation budget", () => {
  it("cancels the whole preparation at the original ten-second ceiling", async () => {
    const native = fixture(); let settled = false;
    const pending = native.prepare().finally(() => { settled = true; });
    const rejected = expect(pending).rejects.toMatchObject({ code: "clock_preparation_timeout" });
    await vi.advanceTimersByTimeAsync(9999); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1); await rejected;
    expect(native.status()).toMatchObject({ preparing: false, ready: false, running: false, fenced: false });
    expect(fs.readdirSync(root)).toEqual([]);
  });
  it("does not make explicit Stop wait for the preparation ceiling", async () => {
    const native = fixture(), pending = native.prepare();
    const rejected = expect(pending).rejects.toMatchObject({ code: "clock_stopped" });
    await vi.advanceTimersByTimeAsync(1000); await native.stop(); await rejected;
    expect(Date.now()).toBe(Date.parse("2026-09-26T12:00:01Z"));
    expect(native.status()).toMatchObject({ preparing: false, ready: false, running: false, fenced: false });
    expect(fs.readdirSync(root)).toEqual([]);
  });
  it("reserves host exclusion while the first account read is pending", async () => {
    const native = fixture(), pending = native.prepare();
    const rejected = expect(pending).rejects.toMatchObject({ code: "clock_stopped" });
    await expect(native.prepare()).rejects.toMatchObject({ code: "clock_busy" });
    expect(native.status()).toMatchObject({ admissionPending: true, preparing: true });
    await native.stop(); await rejected;
  });
  it.each([false, true])("keeps review renewal inside preparation without stopping itself (stalled policy: %s)", async stalled => {
    const native = fixture();
    const context = { account: { profileId: "profile:budget", sessionId: "account_session:budget", accountType: "developer" as const },
      deviceId: "desktop_device_budget", runtimeProfile: "fixture", policyRevision: "fixture", expiresAt: "2026-10-01T00:00:00Z" };
    vi.spyOn(runtimeAccess, "capturePrivateClockRuntimeContext").mockResolvedValue(context);
    vi.spyOn(installAccess, "capturePrivateInstallContext").mockImplementation(() => stalled ? new Promise(() => {}) : Promise.resolve(context));
    // Exercise the host-supplied lifecycle ports without requiring a private
    // executable/archive. The store's real byte/metadata checks have their own suite.
    let released = false;
    const renewal = vi.spyOn(EnvironmentPackageInstallationStore.prototype, "renewReviewedSelection").mockImplementation(async function(owner, _prior, review) {
      const ports = Reflect.get(this, "input") as ConstructorParameters<typeof EnvironmentPackageInstallationStore>[0];
      const release = await ports.stopAndFence(owner, review.packageId);
      try { await ports.authorize(owner, review); return null; }
      finally { release(); released = true; }
    });
    const entry = vi.spyOn(EnvironmentPackageInstallationStore.prototype, "resolveNativeEntry")
      .mockRejectedValue(new EnvironmentClockError("fixture_after_renewal"));
    const stopped = vi.spyOn(native, "stop");
    const pending = native.prepare();
    const rejected = expect(pending).rejects.toMatchObject({ code: stalled ? "clock_preparation_timeout" : "fixture_after_renewal" });
    await vi.advanceTimersByTimeAsync(stalled ? 10000 : 0); await rejected;
    expect(renewal).toHaveBeenCalledTimes(1); expect(stopped).not.toHaveBeenCalled();
    expect(released).toBe(true); expect(entry).toHaveBeenCalledTimes(stalled ? 0 : 1);
    expect(native.status()).toMatchObject({ preparing: false, ready: false, running: false, fenced: false });
    expect(fs.readdirSync(root)).toEqual([]);
  });
});
