import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startDesktopFriendsPartiesCoordinationBroker } from
  "../apps/desktop/src/friends-parties-coordination-broker";

const servers: http.Server[] = [];
const encodedCookie = "helix_session=account_session%3A47b40594-4bbb-49a2-a7aa-e952b5e5f85f";

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) =>
    server.close(() => resolve()),
  )));
});

const startRemote = async (): Promise<string> => {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/account/session/friends-parties-coordination/exchange") {
      if (req.headers.authorization !== "Bearer native-access-secret") {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": `${encodedCookie}; Path=/; HttpOnly; SameSite=Lax`,
        "Cache-Control": "no-store, private",
      });
      res.end(JSON.stringify({
        schema: "helix.friends_parties.coordination_session.v1",
        ok: true,
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        profile_ref: "social_profile:sha256:0123456789abcdef01234567",
      }));
      return;
    }
    if (req.url === "/api/agi/friends-parties/streams/pickup") {
      const chunks:Buffer[]=[];req.on("data",chunk=>chunks.push(Buffer.from(chunk)));req.on("end",()=>{
        res.writeHead(200,{"Content-Type":"application/json"});
        res.end(JSON.stringify({schema:"helix.friend_stream.response.v1",ok:true,received:JSON.parse(Buffer.concat(chunks).toString()),contexts:["shared update"]}));
      });return;
    }
    if (req.url === "/api/agi/friends-parties") {
      if (req.headers.cookie !== encodedCookie) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store, private",
      });
      res.end(JSON.stringify({
        schema: "helix.friends_parties.response.v1",
        ok: true,
        profile: { handle: "remote-friend" },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const brokerCall = async (
  origin: string,
  token: string,
  path: string,
  body: unknown,
) => fetch(`${origin}${path}`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify(body),
});

describe("desktop Friends & Parties coordination broker", () => {
  it.each([
    ["missing", "pickup"], ["missing", "acknowledge"],
    ["expired", "pickup"], ["expired", "acknowledge"],
  ] as const)("reports a %s Friends session for task %s without transport or renewed consent", async (state, operation) => {
    const remoteOrigin = await startRemote();
    let now = Date.now();
    let accountChecks = 0;
    let upstreamCalls = 0;
    let saved: string | null = null;
    const broker = await startDesktopFriendsPartiesCoordinationBroker({
      remoteOrigin, allowInsecureLoopback: true, now: () => now,
      sessionStorage: { load: () => saved, save: value => { saved = value; } },
      verifyTaskAccount: async () => { accountChecks++; return "native-installation"; },
      fetch: async (...args) => { upstreamCalls++; return fetch(...args); },
    });
    try {
      if (state === "expired") {
        expect((await brokerCall(broker.origin, broker.token, "/v1/bootstrap", {
          localProfileId: "owner", localSessionId: "local-session", accessToken: "native-access-secret",
        })).status).toBe(200);
        now += 11 * 60_000;
      }
      const savedBefore = saved;
      upstreamCalls = 0;
      const result = await brokerCall(broker.origin, broker.token, "/v1/task-context", {
        localProfileId: "owner", operation, payload: { destination: { kind: "codex", ref: "binding", epoch: 2, conversation_id: "chat" } },
      });
      expect(result.status).toBe(401);
      expect(await result.json()).toEqual({
        schema: "casimir_desktop_friends_parties_coordination_broker/1", ok: false,
        error: "coordination_session_unavailable",
      });
      expect(upstreamCalls).toBe(0);
      expect(accountChecks).toBe(0);
      expect(saved).toBe(savedBefore);
    } finally { await broker.close(); }
  });

  it("checks the current native account around exact-task transport and supplies its installation identity",async()=>{
    const remoteOrigin=await startRemote();let current=true;let checks=0;
    const broker=await startDesktopFriendsPartiesCoordinationBroker({remoteOrigin,allowInsecureLoopback:true,
      verifyTaskAccount:async(profile,session)=>{checks++;return current&&profile==="owner"&&session==="local-session"?"native-installation":null;}});
    try{
      await brokerCall(broker.origin,broker.token,"/v1/bootstrap",{localProfileId:"owner",localSessionId:"local-session",accessToken:"native-access-secret"});
      const call=()=>brokerCall(broker.origin,broker.token,"/v1/task-context",{localProfileId:"owner",operation:"pickup",payload:{destination:{kind:"codex",ref:"binding",epoch:2,conversation_id:"chat"},installation_id:"forged"}});
      const body=await (await call()).json();expect(body.upstream_body.received.installation_id).toBe("native-installation");expect(checks).toBe(2);
      expect(JSON.stringify(body)).not.toContain("domain-session-secret");
      current=false;expect((await call()).status).toBe(400);
      expect((await brokerCall(broker.origin,broker.token,"/v1/task-context",{localProfileId:"other-owner",operation:"pickup",payload:{}})).status).toBe(400);
    }finally{await broker.close();}
  });
  it("withholds a response if native account verification changes during task transport",async()=>{
    const remoteOrigin=await startRemote();let checks=0;
    const broker=await startDesktopFriendsPartiesCoordinationBroker({remoteOrigin,allowInsecureLoopback:true,
      verifyTaskAccount:async()=>++checks===1?"native-installation":null});
    try{
      await brokerCall(broker.origin,broker.token,"/v1/bootstrap",{localProfileId:"owner",localSessionId:"local-session",accessToken:"native-access-secret"});
      const response=await brokerCall(broker.origin,broker.token,"/v1/task-context",{localProfileId:"owner",operation:"pickup",payload:{destination:{kind:"codex",ref:"binding",epoch:2,conversation_id:"chat"}}});
      expect(response.status).toBe(400);expect(await response.text()).not.toContain("shared update");
    }finally{await broker.close();}
  });
  it("restores an approved finite session after restart without accepting another profile or session", async () => {
    const remoteOrigin = await startRemote();
    let ciphertext: string | null = null;
    const sessionStorage = { load: () => ciphertext, save: (value: string | null) => { ciphertext = value; } };
    const identity = { localProfileId: "profile:owner", localSessionId: "session:owner" };
    let now = Date.now();
    const first = await startDesktopFriendsPartiesCoordinationBroker({ remoteOrigin, allowInsecureLoopback: true, sessionStorage, now: () => now });
    try {
      expect((await brokerCall(first.origin, first.token, "/v1/bootstrap", { ...identity, accessToken: "native-access-secret" })).status).toBe(200);
    } finally { await first.close(); }
    expect(ciphertext).not.toContain("native-access-secret");
    expect(ciphertext).toContain(encodedCookie);
    const second = await startDesktopFriendsPartiesCoordinationBroker({ remoteOrigin, allowInsecureLoopback: true, sessionStorage, now: () => now });
    try {
      const proxy = (patch = {}) => brokerCall(second.origin, second.token, "/v1/proxy", {
        ...identity, method: "GET", path: "/api/agi/friends-parties", body: null, ...patch,
      });
      expect((await proxy({ localSessionId: "session:other" })).status).toBe(401);
      expect((await proxy({ localProfileId: "profile:other" })).status).toBe(401);
      expect(await (await proxy()).json()).toMatchObject({ upstream_status: 200 });
      now += 11 * 60_000;
      expect((await proxy()).status).toBe(401);
    } finally { await second.close(); }
    const changedOrigin = await startDesktopFriendsPartiesCoordinationBroker({ remoteOrigin: await startRemote(), allowInsecureLoopback: true, sessionStorage });
    try {
      expect(await (await brokerCall(changedOrigin.origin, changedOrigin.token, "/v1/status", identity)).json()).toMatchObject({ ready: false });
    } finally { await changedOrigin.close(); }
  });

  it("does not restore old grants that could be bound to the wrong browser account", async () => {
    const remoteOrigin = await startRemote();
    const identity = { localProfileId: "profile:owner", localSessionId: "session:owner" };
    const storage = { load: () => JSON.stringify({ ...identity, remoteOrigin,
      expiresAtMs: Date.now() + 60_000, remoteCookie: encodedCookie,
      remoteProfileRef: "social_profile:sha256:0123456789abcdef01234567" }), save: () => undefined };
    const broker = await startDesktopFriendsPartiesCoordinationBroker({ remoteOrigin,
      allowInsecureLoopback: true, sessionStorage: storage });
    try {
      const result = await brokerCall(broker.origin, broker.token, "/v1/status", identity);
      expect(await result.json()).toMatchObject({ ready: false });
    } finally { await broker.close(); }
  });

  it("holds the domain session in native memory and proxies only the bound local profile", async () => {
    const remoteOrigin = await startRemote();
    const broker = await startDesktopFriendsPartiesCoordinationBroker({
      remoteOrigin,
      allowInsecureLoopback: true,
    });
    try {
      const bootstrap = await brokerCall(broker.origin, broker.token, "/v1/bootstrap", {
        accessToken: "native-access-secret",
        localProfileId: "profile:local-owner",
        localSessionId: "account_session:local-owner",
      });
      expect(bootstrap.status).toBe(200);
      const bootstrapBody = await bootstrap.json();
      expect(bootstrapBody).toMatchObject({
        ok: true,
        ready: true,
        bearer_included: false,
        session_cookie_included: false,
      });
      expect(JSON.stringify(bootstrapBody)).not.toContain("native-access-secret");
      expect(JSON.stringify(bootstrapBody)).not.toContain("domain-session-secret");

      const proxied = await brokerCall(broker.origin, broker.token, "/v1/proxy", {
        localProfileId: "profile:local-owner",
        localSessionId: "account_session:local-owner",
        method: "GET",
        path: "/api/agi/friends-parties",
        // Express can provide an empty parsed body even for a GET request.
        body: {},
      });
      const proxiedBody = await proxied.json();
      expect(proxiedBody).toMatchObject({
        ok: true,
        upstream_status: 200,
        upstream_body: {
          schema: "helix.friends_parties.response.v1",
          ok: true,
        },
      });
      expect(JSON.stringify(proxiedBody)).not.toContain("domain-session-secret");

      const wrongProfile = await brokerCall(broker.origin, broker.token, "/v1/proxy", {
        localProfileId: "profile:other",
        localSessionId: "account_session:local-owner",
        method: "GET",
        path: "/api/agi/friends-parties",
        body: null,
      });
      expect(wrongProfile.status).toBe(401);
      expect(await wrongProfile.json()).toMatchObject({
        error: "coordination_session_unavailable",
      });
    } finally {
      await broker.close();
    }
  });

  it("rejects non-Friends paths before any upstream request", async () => {
    const remoteOrigin = await startRemote();
    const broker = await startDesktopFriendsPartiesCoordinationBroker({
      remoteOrigin,
      allowInsecureLoopback: true,
    });
    try {
      await brokerCall(broker.origin, broker.token, "/v1/bootstrap", {
        accessToken: "native-access-secret",
        localProfileId: "profile:local-owner",
        localSessionId: "account_session:local-owner",
      });
      const result = await brokerCall(broker.origin, broker.token, "/v1/proxy", {
        localProfileId: "profile:local-owner",
        localSessionId: "account_session:local-owner",
        method: "GET",
        path: "/api/account/session",
        body: null,
      });
      expect(result.status).toBe(400);
      expect(await result.json()).toMatchObject({ error: "coordination_path_invalid" });
    } finally {
      await broker.close();
    }
  });
});
