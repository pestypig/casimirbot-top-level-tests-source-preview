import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

it("exposes the mirror in private and signed P1 builds only", async () => {
  for (const [privateLocalMvp, signedP1] of [[false, false], [false, true], [true, false]] as const) {
    const result = await build({
      entryPoints: ["apps/desktop/src/preload.ts"],
      bundle: true, platform: "node", target: "node24", format: "cjs",
      external: ["electron"], write: false,
      define: { __CASIMIR_PRIVATE_LOCAL_MVP__: JSON.stringify(privateLocalMvp),
        __CASIMIR_CODEX_MIRROR_ENABLED__: JSON.stringify(privateLocalMvp || signedP1) },
    });
    let bridge: Record<string, unknown> | undefined;
    runInNewContext(result.outputFiles[0].text, {
      require(name: string) {
        if (name !== "electron") throw new Error("Unexpected preload dependency");
        return { contextBridge: { exposeInMainWorld(_name: string, value: Record<string, unknown>) {
          bridge = value;
        } }, ipcRenderer: { invoke() {}, on() {}, removeListener() {} } };
      },
      window: { addEventListener() {}, removeEventListener() {} },
    });
    expect(bridge).toBeDefined();
    expect(Object.hasOwn(bridge!, "showMessageCloud")).toBe(true);
    expect(Object.hasOwn(bridge!, "showCodexMirror")).toBe(privateLocalMvp || signedP1);
    expect(Object.hasOwn(bridge!, "readCodexMirror")).toBe(privateLocalMvp || signedP1);
  }
});
