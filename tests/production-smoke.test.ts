import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { verifyDeployment } from "../scripts/production-smoke";

const deployment = "https://spotify-clone-ycbq-test-perrysmithmoss-projects.vercel.app";
const publicOrigin = "https://spotify-clone-perrysmithmoss.vercel.app";
const revision = "a".repeat(40);
const state = "__Secure-next-auth.state";
const verifier = "__Secure-next-auth.pkce.code_verifier";

const attributes = "Path=/; HttpOnly; Secure; SameSite=Lax";
const stateCookie = state + "=a; " + attributes;
const verifierCookie = verifier + "=b; " + attributes;

function fixture(t: TestContext, options: { switchAlias?: boolean; cookies?: string[]; preview?: boolean } = {}) {
  const calls: string[] = [];
  let publicLogins = 0;
  const callbackOrigin = options.preview ? deployment : publicOrigin;
  t.mock.method(globalThis, "fetch", async (input: URL, init?: RequestInit) => {
    const { origin, pathname } = input;
    calls.push(origin + pathname);
    assert.ok(origin === deployment || origin === publicOrigin);
    assert.equal(init?.redirect, "manual");
    switch (pathname) {
      case "/auth/login": {
        if (origin === publicOrigin) publicLogins++;
        const buildId = options.switchAlias && publicLogins === 2 ? "build-B" : "build-A";
        return new Response(`<button>Continue with Spotify</button><script id="__NEXT_DATA__">${JSON.stringify({ buildId })}</script>`, { headers: { "x-app-revision": revision } });
      }
      case "/search":
        return new Response(null, { status: 307, headers: { location: "/auth/login?callbackUrl=%2Fsearch" } });
      case "/api/auth/session":
        return Response.json({});
      case "/api/auth/providers":
        return Response.json({ spotify: { id: "spotify" } });
      case "/api/auth/csrf":
        return Response.json({ csrfToken: "csrf" }, { headers: { "set-cookie": "csrf=fixture; Secure; Path=/" } });
      case "/api/auth/signin/spotify": {
        const query = new URLSearchParams({ redirect_uri: callbackOrigin + "/api/auth/callback/spotify", code_challenge_method: "S256", code_challenge: "challenge", state: "state", client_id: "fixture" });
        const response = Response.json({ url: "https://accounts.spotify.com/authorize?" + query });
        for (const cookie of options.cookies ?? [stateCookie, verifierCookie]) {
          response.headers.append("Set-Cookie", cookie);
        }
        return response;
      }
      default:
        throw new Error("Unexpected probe: " + pathname);
    }
  });
  return calls;
}

test("verifies the sign-in journey on each host and finishes by checking the public build", async t => {
  const calls = fixture(t);
  const result = await verifyDeployment(deployment, revision);
  assert.equal(result.build, "build-A");
  assert.equal(calls.filter(url => url === publicOrigin + "/auth/login").length, 2);
  for (const origin of [deployment, publicOrigin]) {
    assert.ok(calls.includes(origin + "/search"));
    assert.ok(calls.includes(origin + "/api/auth/signin/spotify"));
  }
  assert.equal(calls.at(-1), publicOrigin + "/auth/login");
});

test("rejects an alias switch to a different build of the same commit", async t => {
  fixture(t, { switchAlias: true });
  await assert.rejects(verifyDeployment(deployment, revision), /Public alias changed/);
});

for (const missing of [state, verifier]) {
  test(`rejects a sign-in handoff missing ${missing}`, async t => {
    fixture(t, { cookies: [missing === state ? verifierCookie : stateCookie] });
    await assert.rejects(verifyDeployment(deployment, revision), { message: "Missing or ambiguous OAuth cookie " + missing });
  });
}

test("rejects a deleted verifier cookie", async t => {
  fixture(t, { cookies: [stateCookie, verifierCookie + "; Max-Age=0"] });
  await assert.rejects(verifyDeployment(deployment, revision), /Expired OAuth cookie/);
});

for (const [description, cookie, error] of [
  ["wrong path", verifierCookie.replace("Path=/", "Path=/api/auth/signin"), /callback path/],
  ["missing path", verifierCookie.replace("Path=/; ", ""), /callback path/],
  ["wrong domain", verifierCookie + "; Domain=vercel.app", /cookie domain/],
  ["strict same-site", verifierCookie.replace("SameSite=Lax", "SameSite=Strict"), /cross-site callback/],
  ["missing HttpOnly", verifierCookie.replace("HttpOnly; ", ""), /Secure and HttpOnly/],
  ["missing Secure", verifierCookie.replace("Secure; SameSite", "SameSite"), /Secure and HttpOnly/],
] as const) {
  test(`rejects an OAuth cookie with ${description}`, async t => {
    fixture(t, { cookies: [stateCookie, cookie] });
    await assert.rejects(verifyDeployment(deployment, revision), error);
  });
}

test("preview mode probes only the immutable preview and expects its callback", async t => {
  const calls = fixture(t, { preview: true });
  await verifyDeployment(deployment, revision, true);
  assert.ok(calls.every(url => url.startsWith(deployment + "/")));
});
