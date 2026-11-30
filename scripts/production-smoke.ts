import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const publicOrigin = "https://spotify-clone-perrysmithmoss.vercel.app";

function get(origin: string, path: string) {
  return fetch(new URL(path, origin), {
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(12_000),
  });
}

async function loginBuild(origin: string, revision: string) {
  const response = await get(origin, "/auth/login");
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

async function checkSpotifySignIn(origin: string, callbackOrigin: string) {
  const csrf = await get(origin, "/api/auth/csrf");
  assert.equal(csrf.status, 200);
  const { csrfToken } = await csrf.json();
  assert.ok(typeof csrfToken === "string" && csrfToken.length > 0, "Missing sign-in token");
  const cookie = csrf.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  const start = await fetch(new URL("/api/auth/signin/spotify", origin), {
    method: "POST",
    headers: { cookie },
    body: new URLSearchParams({ csrfToken, callbackUrl: "/", json: "true" }),
    redirect: "manual",
    signal: AbortSignal.timeout(12_000),
  });
  assert.equal(start.status, 200, "Spotify sign-in did not start");
  for (const name of ["__Secure-next-auth.state", "__Secure-next-auth.pkce.code_verifier"]) {
    const header = start.headers.getSetCookie().find(line => line.startsWith(name + "="));
    const [pair, ...attributes] = (header ?? "").split(";").map(part => part.trim());
    assert.ok(pair.slice(name.length + 1), `Missing OAuth cookie ${name}`);
    const flags = attributes.map(attribute => attribute.toLowerCase());
    assert.ok(flags.includes("secure"), `Missing Secure flag on ${name}`);
    const maxAge = flags.find(flag => flag.startsWith("max-age="));
    const expires = flags.find(flag => flag.startsWith("expires="));
    assert.ok(maxAge ? Number(maxAge.slice(8)) > 0 : !expires || Date.parse(expires.slice(8)) > Date.now(), `Expired OAuth cookie ${name}`);
  }
  const { url } = await start.json();
  const auth = new URL(url);
  assert.equal(auth.origin + auth.pathname, "https://accounts.spotify.com/authorize");
  assert.equal(auth.searchParams.get("redirect_uri"), callbackOrigin + "/api/auth/callback/spotify");
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.ok(auth.searchParams.get("state") && auth.searchParams.get("code_challenge") &&
    auth.searchParams.get("client_id"), "Missing OAuth parameters");
  assert.ok(!auth.searchParams.has("client_secret"), "Client secret in authorization URL");
}

async function checkAnonymousJourney(origin: string, callbackOrigin: string) {
  const search = await get(origin, "/search");
  assert.ok([302, 307].includes(search.status), "Anonymous search did not redirect");
  const location = search.headers.get("location");
  assert.ok(location, "Missing login redirect");
  const login = new URL(location, origin);
  assert.ok(login.origin === origin || login.origin === callbackOrigin, "Login redirect left the application");
  assert.equal(login.pathname, "/auth/login");
  assert.equal(login.searchParams.get("callbackUrl"), "/search");

  const session = await get(origin, "/api/auth/session");
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), {}, "Unexpected anonymous session");

  const providers = await get(origin, "/api/auth/providers");
  assert.equal(providers.status, 200);
  assert.equal((await providers.json()).spotify?.id, "spotify", "Spotify provider unavailable");
  await checkSpotifySignIn(origin, callbackOrigin);
}

export async function verifyDeployment(deployment: string, revision: string, deploymentOnly = false) {
  assert.match(deployment ?? "", /^https:\/\/spotify-clone-ycbq-[a-z0-9]+-perrysmithmoss-projects\.vercel\.app$/, "Unexpected Vercel deployment URL");
  assert.match(revision ?? "", /^[a-f0-9]{40}$/, "Expected a full Git commit SHA");
  const build = await loginBuild(deployment, revision);
  const origin = deploymentOnly ? deployment : publicOrigin;
  await checkAnonymousJourney(deployment, origin);
  if (!deploymentOnly) {
    assert.equal(await loginBuild(publicOrigin, revision), build, "Public alias serves a different build");
    await checkAnonymousJourney(publicOrigin, publicOrigin);
    assert.equal(await loginBuild(publicOrigin, revision), build, "Public alias changed during the smoke test");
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
