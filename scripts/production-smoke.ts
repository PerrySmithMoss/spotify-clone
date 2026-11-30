import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const publicOrigin = "https://spotify-clone-perrysmithmoss.vercel.app";

type Probe = (origin: string, path: string, init?: RequestInit) => Promise<Response>;

async function loginBuild(probe: Probe, origin: string, revision: string) {
  const response = await probe(origin, "/auth/login");
  assert.equal(response.status, 200, "Login did not return HTTP 200");
  assert.equal(response.headers.get("x-app-revision"), revision, "Login serves a different Git revision");
  const html = await response.text();
  const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/gi) ?? [];
  assert.ok(buttons.some(button => /Continue with (?:<!-- -->)?Spotify<\/button>$/i.test(button)), "Login button missing");
  const data = html.match(/<script\b[^>]*\bid="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(data, "Next.js page data missing");
  const { buildId } = JSON.parse(data[1]) as { buildId?: string };
  assert.ok(typeof buildId === "string" && buildId.length > 0, "Next.js build ID missing");
  return buildId;
}

const callbackPath = "/api/auth/callback/spotify";
const signInPath = "/api/auth/signin/spotify";

function cookieForRequest(headers: Headers, name: string, origin: string, requestPath: string) {
  const cookies = headers.getSetCookie().filter(line => line.startsWith(name + "="));
  assert.ok(cookies.length === 1, `Missing or ambiguous OAuth cookie ${name}`);
  const [pair, ...parts] = cookies[0].split(";").map(part => part.trim());
  assert.ok(pair.slice(name.length + 1), `Empty OAuth cookie ${name}`);
  const attributes = new Map<string, string>();
  for (const part of parts) {
    const [attribute, ...value] = part.split("=");
    attributes.set(attribute.toLowerCase(), value.join("="));
  }
  assert.ok(attributes.has("secure") && attributes.has("httponly"), `OAuth cookie ${name} must be Secure and HttpOnly`);
  const sameSite = attributes.get("samesite")?.toLowerCase() ?? "lax";
  assert.ok(sameSite === "lax" || sameSite === "none" || (sameSite === "strict" && requestPath === signInPath),
    `OAuth cookie ${name} excludes the cross-site callback`);
  // Each allowed Vercel host is a separate site. A parent vercel.app cookie is rejected by browsers.
  const cookieDomain = attributes.get("domain");
  const path = attributes.get("path");
  if (name.startsWith("__Host-")) {
    assert.ok(cookieDomain === undefined && path === "/", `Invalid __Host- scope for ${name}`);
  }
  if (cookieDomain !== undefined) {
    const domain = cookieDomain.replace(/^\./, "").toLowerCase();
    assert.equal(domain, new URL(origin).hostname, `Invalid OAuth cookie domain for ${name}`);
  }
  // Without Path, the sign-in request defaults to /api/auth/signin, outside the callback path.
  assert.ok(path?.startsWith("/") && (requestPath === path ||
    requestPath.startsWith(path.endsWith("/") ? path : path + "/")), `OAuth cookie ${name} excludes the request path`);
  const maxAge = attributes.get("max-age");
  const expires = attributes.get("expires");
  assert.ok(maxAge !== undefined ? /^\d+$/.test(maxAge) && Number(maxAge) > 0 :
    expires === undefined || Date.parse(expires) > Date.now(), `Expired OAuth cookie ${name}`);
  return pair;
}

async function checkSpotifySignIn(probe: Probe, origin: string, callbackOrigin: string) {
  const csrf = await probe(origin, "/api/auth/csrf");
  assert.equal(csrf.status, 200);
  const { csrfToken } = await csrf.json();
  assert.ok(typeof csrfToken === "string" && csrfToken.length > 0, "Missing sign-in token");
  const cookie = cookieForRequest(csrf.headers, "__Host-next-auth.csrf-token", origin, signInPath);
  const start = await probe(origin, signInPath, {
    method: "POST",
    headers: { cookie },
    body: new URLSearchParams({ csrfToken, callbackUrl: "/", json: "true" }),
  });
  assert.equal(start.status, 200, "Spotify sign-in did not start");
  for (const name of ["__Secure-next-auth.state", "__Secure-next-auth.pkce.code_verifier"]) {
    cookieForRequest(start.headers, name, origin, callbackPath);
  }
  const { url } = await start.json();
  const auth = new URL(url);
  assert.equal(auth.origin + auth.pathname, "https://accounts.spotify.com/authorize");
  assert.equal(auth.searchParams.get("redirect_uri"), callbackOrigin + callbackPath);
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.ok(auth.searchParams.get("state") && auth.searchParams.get("code_challenge") &&
    auth.searchParams.get("client_id"), "Missing OAuth parameters");
  assert.ok(!auth.searchParams.has("client_secret"), "Client secret in authorization URL");
}

async function checkAnonymousJourney(probe: Probe, origin: string, callbackOrigin: string) {
  const search = await probe(origin, "/search");
  assert.ok([302, 307].includes(search.status), "Anonymous search did not redirect");
  const location = search.headers.get("location");
  assert.ok(location, "Missing login redirect");
  const login = new URL(location, origin);
  assert.ok(login.origin === origin || login.origin === callbackOrigin, "Login redirect left the application");
  assert.equal(login.pathname, "/auth/login");
  assert.equal(login.searchParams.get("callbackUrl"), "/search");

  const session = await probe(origin, "/api/auth/session");
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), {}, "Unexpected anonymous session");

  const providers = await probe(origin, "/api/auth/providers");
  assert.equal(providers.status, 200);
  assert.equal((await providers.json()).spotify?.id, "spotify", "Spotify provider unavailable");
  await checkSpotifySignIn(probe, origin, callbackOrigin);
}

export async function verifyDeployment(deployment: string, revision: string, deploymentOnly = false) {
  assert.match(deployment ?? "", /^https:\/\/spotify-clone-ycbq-[a-z0-9]+-perrysmithmoss-projects\.vercel\.app$/, "Unexpected Vercel deployment URL");
  assert.match(revision ?? "", /^[a-f0-9]{40}$/, "Expected a full Git commit SHA");
  const expectedHost = new URL(deployment).hostname;
  const probe: Probe = async (origin, path, init) => {
    const response = await fetch(new URL(path, origin), {
      ...init, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(12_000),
    });
    assert.equal(response.headers.get("x-app-deployment"), expectedHost, `Unexpected deployment serving ${origin}${path}`);
    return response;
  };
  const build = await loginBuild(probe, deployment, revision);
  const origin = deploymentOnly ? deployment : publicOrigin;
  await checkAnonymousJourney(probe, deployment, origin);
  if (!deploymentOnly) {
    assert.equal(await loginBuild(probe, publicOrigin, revision), build, "Public alias serves a different build");
    await checkAnonymousJourney(probe, publicOrigin, publicOrigin);
    assert.equal(await loginBuild(probe, publicOrigin, revision), build, "Public alias changed during the smoke test");
  }
  return { revision, build, origin, deploymentUrl: deployment, result: "passed" };
}

async function main() {
  const [deployment, revision, mode] = process.argv.slice(2);
  assert.ok(mode === undefined || mode === "--deployment-only", "Unknown smoke mode");
  for (let attempt = 1; ; attempt++) {
    try {
      console.log(JSON.stringify(await verifyDeployment(deployment, revision, mode === "--deployment-only")));
      return;
    } catch (error) {
      if (attempt === 4) throw error;
      console.warn(`Smoke attempt ${attempt} failed: ${error instanceof Error ? error.message : "unknown error"}`);
      await delay(12_000);
    }
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : "Production smoke failed");
    process.exitCode = 1;
  });
}
