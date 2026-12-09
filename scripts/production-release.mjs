import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const env = process.env;
const root = "repos/" + env.GITHUB_REPOSITORY;
const origin = "https://spotify-clone-perrysmithmoss.vercel.app";
const immutableURL =
  /^https:\/\/spotify-clone-ycbq-[a-z0-9]+-perrysmithmoss-projects\.vercel\.app$/;

function api(path) {
  return JSON.parse(
    execFileSync("gh", ["api", root + "/" + path], { encoding: "utf8" }),
  );
}

function trusted(record) {
  return (
    record?.environment === "Production" &&
    record.creator?.login === "vercel[bot]" &&
    Number.isSafeInteger(record.id) &&
    record.id > 0
  );
}

function activeRelease() {
  const [deployment] = api("deployments?environment=Production&per_page=1");
  if (!trusted(deployment) || !/^[a-f0-9]{40}$/.test(deployment.sha)) return;
  const [status] = api("deployments/" + deployment.id + "/statuses?per_page=1");
  if (
    !trusted(status) ||
    status.state !== "success" ||
    !immutableURL.test(status.environment_url)
  )
    return;
  return {
    deployment: deployment.id,
    status: status.id,
    sha: deployment.sha,
    url: status.environment_url,
  };
}

function summary(message) {
  appendFileSync(env.GITHUB_STEP_SUMMARY, message + "\n");
}

// Existing deployment/manual consumers still read the deployment-scoped status.
function legacyStatus(release, state) {
  if (env.GITHUB_EVENT_NAME === "schedule") return;
  try {
    execFileSync("gh", ["api", "--method", "POST", root + "/statuses/" + release.sha, "--input", "-"], {
      input: JSON.stringify({
        context: `maintenance/production-smoke/${release.deployment}/${release.status}`,
        state,
        description: `Public release smoke: ${state}`,
        target_url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
      }),
      stdio: ["pipe", "ignore", "pipe"],
    });
  } catch {
    console.warn("Could not update the legacy production smoke status.");
  }
}

function select() {
  const release = activeRelease();
  if (!release) {
    summary("Skipped. No current successful Vercel production deployment.");
    return;
  }
  if (env.GITHUB_EVENT_NAME === "deployment_status") {
    if (
      String(release.deployment) !== env.EVENT_DEPLOYMENT ||
      String(release.status) !== env.EVENT_STATUS ||
      release.sha !== env.EVENT_REVISION
    ) return;
    // The active production revision can still be serving after main advances.
    const main = api(`compare/${release.sha}...main?per_page=1`);
    if (!["identical", "ahead"].includes(main.status) || main.merge_base_commit?.sha !== release.sha) {
      summary("Skipped. The deployment revision is outside the default branch history.");
      return;
    }
  }
  legacyStatus(release, "pending");
  for (const [key, value] of Object.entries(release))
    appendFileSync(env.GITHUB_OUTPUT, key + "=" + value + "\n");
}

function report() {
  const { JOB, PROBE, PROBE_ATTEMPT, GITHUB_RUN_ATTEMPT } = env;
  // GitHub retains outputs from skipped jobs in a partial rerun.
  if (
    PROBE_ATTEMPT !== GITHUB_RUN_ATTEMPT ||
    JOB !== PROBE ||
    (PROBE !== "success" && PROBE !== "failure")
  )
    return;

  const message = `${PROBE} for ${origin} at ${env.REVISION} (${env.DEPLOYMENT_ID}/${env.STATUS_ID}, ${env.DEPLOYMENT_URL})`;
  const active = activeRelease();
  if (
    !active ||
    String(active.deployment) !== env.DEPLOYMENT_ID ||
    String(active.status) !== env.STATUS_ID ||
    active.sha !== env.REVISION ||
    active.url !== env.DEPLOYMENT_URL
  ) {
    summary("Skipped. The production deployment changed during the probe.");
    return;
  }

  const started = Date.parse(env.PROBE_STARTED);
  const completed = Date.parse(env.PROBE_COMPLETED);
  const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
  if (!timestamp.test(env.PROBE_STARTED) || !timestamp.test(env.PROBE_COMPLETED) ||
    !Number.isFinite(started) || !Number.isFinite(completed) || completed < started)
    throw Error("Invalid smoke probe timestamps");

  // One completed check per observed attempt. GitHub rotates old checks of the same name.
  const name = "Spotify production probe";
  const run = Number(env.GITHUB_RUN_ID);
  const attempt = Number(GITHUB_RUN_ATTEMPT);
  if (
    !Number.isSafeInteger(run) ||
    run < 1 ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1
  ) {
    throw Error("Missing workflow run or attempt identity");
  }
  const target = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${run}/attempts/${attempt}`;
  execFileSync(
    "gh",
    ["api", "--method", "POST", root + "/check-runs", "--input", "-"],
    {
      input: JSON.stringify({
        name,
        head_sha: active.sha,
        status: "completed",
        conclusion: PROBE,
        details_url: target,
        external_id: JSON.stringify({
          deployment: active.deployment,
          status: active.status,
          origin,
          url: active.url,
          run,
          attempt,
        }),
        started_at: env.PROBE_STARTED,
        completed_at: env.PROBE_COMPLETED,
        output: { title: name, summary: message },
      }),
      stdio: ["pipe", "ignore", "inherit"],
    },
  );
  legacyStatus(active, PROBE);
  summary(message);
}

if (process.argv[2] === "select") select();
else if (process.argv[2] === "report") report();
else throw Error("Choose select or report");
