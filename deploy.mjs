/* global process, URL, AbortController, setTimeout, clearTimeout, Buffer, fetch */
// The cloud-run-deploy action (README.md): build an image on the runner, push it to Artifact
// Registry and deploy it to Cloud Run, with no stored Google key.
//
// The job signs in to Google itself. It asks GitHub for the job's identity token, for the
// customer's own sign-in provider, swaps it at Google for a token, and uses that to get a
// token for the deploy account that lasts an hour. This step keeps the tokens in memory. Each
// is masked at once. The deploy account's token is handed to `docker login` on stdin and to
// `gcloud` in its environment, never on a command line, and never written to GITHUB_ENV, an
// output, the step's state or the log. `docker login` keeps the sign-in in the job's own docker
// settings until this action's last step signs out.
//
// None of that is a wall. Code that runs in the job runs as the same user as this step, and any
// step of a job with `id-token: write` can ask GitHub for an identity token of its own. What
// limits a job is what the customer granted at Google.
//
// Groundbox is told when a deploy starts and how it ends, so the dashboard can show it. That is
// never in the deploy's way: no failure there fails the job.
//
// No dependencies, and no program is started through a shell. Everything takes what it needs as
// arguments (fetch, a function that runs a program, the environment, the file system, a clock),
// so the tests run it with fakes. Only the last lines of this file wire the real ones.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

/** The only two Google addresses a sign-in token is sent to. Neither is an input. */
export const STS_URL = "https://sts.googleapis.com/v1/token";
const IAM_CREDENTIALS = "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/";
const PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const DEFAULT_API_URL = "https://api.groundbox.dev";
const USER_AGENT = "groundbox-cloud-run-deploy";
const ALLOWED_EVENTS = ["push", "workflow_dispatch"];
/** The most a child process's captured output is kept, per stream. */
const CAPTURE_LIMIT = 1024 * 1024;
/** How long a program that has ended is waited for when something it started still holds its output open. */
const EXIT_GRACE_MS = 10_000;
/** The longest line of a program's output that is held back to be read whole. Longer than any token. */
const LINE_LIMIT = 64 * 1024;
/**
 * Google sign-in is tried again a few times on these. A refusal (400, 403) is final, except that the
 * deploy account's own 403 is waited out (accountWaitMs): a rule made a moment ago is refused at first.
 */
const GOOGLE_TRIES = 4;
const retryable = (status) => status === 408 || status === 429 || status >= 500;

/**
 * Lines of `flags` may not say any of these: the action sets them itself, or they would change
 * who the deploy runs as, what it deploys or where the traffic goes.
 */
export const REFUSED_FLAGS = [
  "--project",
  "--region",
  "--image",
  "--format",
  "--account",
  "--impersonate-service-account",
  "--access-token-file",
  "--flags-file",
  "--configuration",
  "--tag",
  "--no-traffic",
  "--to-revisions",
  "--to-latest",
  "--source",
  "--async",
  "--regions",
  "--platform",
  "--cluster",
  "--cluster-location",
  "--kubeconfig",
  "--context",
  "--namespace",
];

export const DEFAULT_TIMING = {
  /** Asking GitHub for an identity token. */
  oidcMs: 10_000,
  /** One sign-in call to Google, and the wait before it is tried again. */
  googleMs: 30_000,
  googleRetryMs: 500,
  /** How long a new rule at Google is waited for, and the wait between tries. It took two minutes in December 2026. */
  accountWaitMs: 180_000,
  accountRetryMs: 10_000,
  /** The "started" report: one try. */
  reportStartMs: 5_000,
  /** The final report: each try, the wait between tries, and how long it keeps trying. */
  reportTryMs: 5_000,
  reportRetryMs: 5_000,
  reportWindowMs: 20_000,
};

/** A line the runner would read as a command: it skips more kinds of leading space than \s does. */
// eslint-disable-next-line no-control-regex
const RUNNER_SPACE_THEN_COMMAND = /^[\s\u0085\u001c-\u001f]*::/;

/** A problem the customer can act on. The message is the sentence; details are printed under it. */
class Stop extends Error {
  constructor(message, details = []) {
    super(message);
    this.details = details;
  }
}

// --- Text ------------------------------------------------------------------

// Terminal colour and cursor codes.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
// eslint-disable-next-line no-control-regex
const ANY_CONTROL = /[\u0000-\u001f\u007f]/;

/** Text from a program or a server as plain text: no colour codes, no control characters but the line break. */
function plainText(text) {
  return String(text ?? "")
    .replace(ANSI, "")
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL, "");
}

/** One line, at most `max` characters. */
function oneLine(text, max = 300) {
  const line = plainText(text).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function reasonOf(error) {
  return oneLine(error && error.message ? error.message : String(error), 200);
}

// --- The log ---------------------------------------------------------------

/** How much of a secret has to show up in a server's words for the whole run of letters to be hidden. */
const PIECE = 16;

/**
 * Writes the step's log. Every secret this step learns is registered with `mask` before anything
 * else is written: the runner hides it from then on, and this log replaces it itself as well.
 */
function createLog(write) {
  const secrets = new Set();
  const scrub = (text) => {
    let out = String(text);
    for (const secret of secrets) out = out.split(secret).join("***");
    return out;
  };
  const holdsPiece = (word) => {
    for (const secret of secrets) {
      for (let at = 0; at + PIECE <= word.length; at++) if (secret.includes(word.slice(at, at + PIECE))) return true;
    }
    return false;
  };
  const line = (text) => write(`${text}\n`);
  // The data of a workflow command, as the runner wants it escaped.
  const data = (text) => scrub(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  // A line that is not a command of ours: the runner must not read one into it.
  const inert = (text) => text.replace(/\r/g, " ").replace(/##\[/g, "## [");
  const plain = (text) => {
    for (const each of inert(scrub(text)).split("\n")) line(RUNNER_SPACE_THEN_COMMAND.test(each) ? `| ${each}` : each);
  };
  return {
    scrub,
    /**
     * For words a server sent back, which may quote the request: a whole secret, a piece of one,
     * or anything shaped like a Google or GitHub token is hidden.
     */
    safe(text) {
      return scrub(plainText(text))
        .replace(/eyJ[A-Za-z0-9_-]{8,}(\.[A-Za-z0-9_-]*)*|ya29\.[A-Za-z0-9._~+/=-]*/g, "***")
        .replace(/[A-Za-z0-9._~+/=-]{16,}/g, (word) => (holdsPiece(word) ? "***" : word));
    },
    /** Never shows this value, and tells the runner to hide it too. */
    mask(secret) {
      if (typeof secret !== "string" || secret.length < 6) return;
      secrets.add(secret);
      if (!ANY_CONTROL.test(secret)) line(`::add-mask::${secret}`);
    },
    /** Never shows this value. For one the runner hides already. */
    hide(secret) {
      if (typeof secret === "string" && secret.length >= 6) secrets.add(secret);
    },
    info: plain,
    /** A line a program printed. It can never be read as a workflow command. */
    child: (text) => plain(plainText(text)),
    debug: (text) => line(`::debug::${data(text)}`),
    warning: (text) => line(`::warning::${data(text)}`),
    error: (text) => line(`::error::${data(text)}`),
    group: (title) => line(`::group::${data(title)}`),
    endGroup: () => line("::endgroup::"),
  };
}

/** Takes a program's output as it comes and hands it on a whole line at a time. */
function lineRelay(onLine, scrub) {
  const decoder = new StringDecoder("utf8");
  let held = "";
  return {
    push(chunk) {
      held += typeof chunk === "string" ? chunk : decoder.write(chunk);
      const lines = held.split(/\r\n|\n|\r/);
      held = lines.pop();
      for (const line of lines) onLine(line);
      if (held.length > LINE_LIMIT) {
        // Whole secrets are hidden before the line is cut, and the end stays, so one that is
        // only half here is not cut in two.
        held = scrub(held);
        onLine(held.slice(0, -LINE_LIMIT / 4));
        held = held.slice(-LINE_LIMIT / 4);
      }
    },
    end() {
      held += decoder.end();
      if (held !== "") onLine(held);
      held = "";
    },
  };
}

// --- Inputs ----------------------------------------------------------------

/** The runner passes an input as INPUT_<NAME>: upper case, hyphens kept. */
function input(env, name) {
  return String(env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
}

const PROJECT_ID = "[a-z][a-z0-9-]{4,28}[a-z0-9]";
const PATTERNS = {
  provider: /^projects\/[1-9][0-9]{5,19}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{4,32}\/providers\/[a-z0-9-]{4,32}$/,
  serviceAccount: new RegExp(`^[a-z][a-z0-9-]{4,28}[a-z0-9]@${PROJECT_ID}\\.iam\\.gserviceaccount\\.com$`),
  project: new RegExp(`^${PROJECT_ID}$`),
  region: /^[a-z]{2,20}-[a-z]{3,20}[0-9]{1,2}$/,
  service: /^[a-z]([a-z0-9-]{0,47}[a-z0-9])?$/,
  // <location>-docker.pkg.dev/<project>/<repository>/<name>. The deploy account's token is sent
  // to this host by `docker login`, so nothing but Artifact Registry is taken.
  image: new RegExp(`^[a-z]{2,20}(-[a-z]{3,20}[0-9]{1,2})?-docker\\.pkg\\.dev/${PROJECT_ID}/[a-z]([a-z0-9-]{0,61}[a-z0-9])?/[a-z0-9]+((\\.|__?|-+)[a-z0-9]+)*$`),
  tag: /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/,
  path: /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/,
  buildArg: /^[A-Za-z_][A-Za-z0-9_]*=/,
  platform: /^[a-z0-9]+\/[a-z0-9_.]+(\/[a-z0-9_.]+)?$/,
  cacheScope: /^[A-Za-z0-9._-]{1,100}$/,
  flagName: /^--[a-z0-9][a-z0-9-]*$/,
  branch: /^[A-Za-z0-9._/-]+$/,
  revision: /^[a-z][a-z0-9-]{0,62}$/,
  digest: /^sha256:[0-9a-f]{64}$/,
  registry: /^[a-z0-9]+(-[a-z0-9]+)*-docker\.pkg\.dev$/,
};

const COPY = "Copy it from the workflow Groundbox shows for this service.";

function required(env, name, pattern, what) {
  const value = input(env, name);
  if (value === "") throw new Stop(`The \`${name}\` input is missing. ${COPY}`);
  if (!pattern.test(value)) throw new Stop(`The \`${name}\` input must be ${what}.`);
  return value;
}

function flag(env, name, fallback) {
  const value = (input(env, name) || fallback).toLowerCase();
  if (value !== "true" && value !== "false") throw new Stop(`The \`${name}\` input must be \`true\` or \`false\`.`);
  return value === "true";
}

/** A file or folder in the checkout: relative, no `..`, and never something docker would read as an option or stdin. */
function inCheckout(name, value) {
  if (!PATTERNS.path.test(value) || value.startsWith("-") || value.split("/").includes("..") || value.length > 200) {
    throw new Stop(`The \`${name}\` input must be a path inside the checkout, like \`app\` or \`app/Dockerfile\`: no \`..\`, no spaces, not starting with \`/\` or \`-\`.`);
  }
  return value;
}

/** The lines of a multi-line input that are not empty. */
function lines(env, name) {
  return input(env, name)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * One line of `flags`: one gcloud argument. gcloud also takes a flag's name cut short when only
 * one flag starts that way, so any start of a refused name is refused too.
 */
function checkFlag(line, number) {
  const name = line.split("=")[0];
  if (ANY_CONTROL.test(line) || !PATTERNS.flagName.test(name)) {
    throw new Stop(`Line ${number} of \`flags\` is not a flag. Each line is one flag, written \`--name\` or \`--name=value\`.`);
  }
  const refused = REFUSED_FLAGS.find((each) => each.startsWith(name));
  if (refused) {
    const how = name === refused ? "" : `, which gcloud can read as \`${refused}\``;
    throw new Stop(`Line ${number} of \`flags\` is \`${name}\`${how}. \`${refused}\` is not taken in \`flags\`.`);
  }
  return line;
}

/** Where the reports go, and the audience asked for them: `<api-url>/v1/deploys`. */
function groundboxApi(value) {
  const given = value === "" ? DEFAULT_API_URL : value;
  let url;
  try {
    url = new URL(given);
  } catch {
    throw new Stop("The `api-url` input is not an address. Leave it out to use https://api.groundbox.dev.");
  }
  if (url.protocol !== "https:" || url.hostname === "" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || ANY_CONTROL.test(given)) {
    throw new Stop("The `api-url` input must be an https:// address with no sign-in, query or fragment. Leave it out to use https://api.groundbox.dev.");
  }
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}`;
  return { audience: `${base}/v1/deploys`, reportUrl: `${base}/v1/deploys/report` };
}

/** The action's inputs, checked. Throws a sentence for the first one that is wrong. */
export function readInputs(env) {
  const provider = required(env, "workload-identity-provider", PATTERNS.provider, "`projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`");
  const serviceAccount = required(env, "service-account", PATTERNS.serviceAccount, "a service account, like `name@my-project.iam.gserviceaccount.com`");
  const project = required(env, "project", PATTERNS.project, "a Google Cloud project id");
  const region = required(env, "region", PATTERNS.region, "a Cloud Run region, like `us-central1`");
  const image = required(env, "image", PATTERNS.image, "an Artifact Registry image without a tag, like `us-central1-docker.pkg.dev/my-project/apps/web`");
  if (image.length > 200) throw new Stop("The `image` input is longer than 200 characters.");

  const services = input(env, "service").split(/\s+/).filter(Boolean);
  if (!services.every((service) => PATTERNS.service.test(service))) {
    throw new Stop("The `service` input must be Cloud Run service names (lower case letters, digits and hyphens), separated by spaces or new lines.");
  }
  // Lines for services this call does not deploy are fine: a workflow can pick its services as it runs.
  const urls = new Map();
  lines(env, "urls").forEach((line, given) => {
    const at = line.indexOf("=");
    const service = line.slice(0, Math.max(at, 0)).trim();
    const url = httpsUrl(line.slice(at + 1).trim());
    if (!PATTERNS.service.test(service) || url === "") throw new Stop(`Line ${given + 1} of \`urls\` is not \`<service>=https://<address>\`.`);
    urls.set(service, url);
  });
  const build = flag(env, "build", "true");
  if (!build && services.length === 0) throw new Stop("There is nothing to do: `build` is `false` and `service` is empty.");

  const tag = input(env, "tag") || String(env.GITHUB_SHA ?? "");
  if (!PATTERNS.tag.test(tag)) throw new Stop("The `tag` input must be an image tag: letters, digits, `.`, `_` and `-`. Left empty, it is the commit.");

  const context = inCheckout("context", input(env, "context") || ".");
  const dockerfile = input(env, "dockerfile") === "" ? "" : inCheckout("dockerfile", input(env, "dockerfile"));

  // The values can be secrets, so a wrong line is named by its number only.
  const buildArgs = lines(env, "build-args");
  buildArgs.forEach((line, at) => {
    if (!PATTERNS.buildArg.test(line) || ANY_CONTROL.test(line)) throw new Stop(`Line ${at + 1} of \`build-args\` is not \`KEY=VALUE\`.`);
  });

  const platforms = input(env, "platforms")
    .split(",")
    .map((each) => each.trim())
    .filter(Boolean);
  if (!platforms.every((each) => PATTERNS.platform.test(each))) throw new Stop("The `platforms` input must be platforms like `linux/amd64`, separated by commas.");

  const cacheScope = input(env, "cache-scope");
  // A comma here would add settings of its own to docker's cache options.
  if (cacheScope !== "" && !PATTERNS.cacheScope.test(cacheScope)) throw new Stop("The `cache-scope` input can hold only letters, digits, `.`, `_` and `-`.");

  const command = input(env, "command") || "update";
  if (command !== "update" && command !== "deploy") throw new Stop("The `command` input must be `update` or `deploy`.");
  const flags = lines(env, "flags").map((line, at) => checkFlag(line, at + 1));
  const removeOld = flag(env, "remove-old-revisions", "false");

  const productionBranch = input(env, "production-branch");
  if (productionBranch !== "" && (!PATTERNS.branch.test(productionBranch) || Buffer.byteLength(productionBranch) > 100)) {
    throw new Stop("The `production-branch` input must be a branch name of at most 100 characters: letters, digits, `.`, `_`, `-` and `/`.");
  }

  return {
    provider,
    serviceAccount,
    project,
    region,
    image,
    services,
    urls,
    build,
    tag,
    dockerfile,
    context,
    buildArgs,
    platforms: platforms.join(","),
    cacheScope,
    command,
    flags,
    removeOld,
    productionBranch,
    report: flag(env, "report", "true"),
    api: groundboxApi(input(env, "api-url")),
  };
}

// --- The commands ----------------------------------------------------------

/** `docker …` that builds the image and pushes it. */
export function buildArgs({ image, tag, context, dockerfile = "", buildArgs: values = [], platforms = "", cacheScope = "", metadataFile }) {
  return [
    "buildx",
    "build",
    ...(dockerfile ? ["--file", dockerfile] : []),
    "--tag",
    `${image}:${tag}`,
    ...values.flatMap((value) => ["--build-arg", value]),
    ...(platforms ? ["--platform", platforms] : []),
    "--push",
    "--provenance=false",
    "--metadata-file",
    metadataFile,
    // With no cache flag at all, a Groundbox runner adds its own cache.
    ...(cacheScope ? ["--cache-from", `type=gha,scope=${cacheScope}`, "--cache-to", `type=gha,scope=${cacheScope},mode=max,ignore-error=true`] : []),
    context,
  ];
}

const where = ({ project, region }) => ["--project", project, "--region", region];

/** `gcloud …` that puts the image on one service. */
export function deployArgs({ command = "update", service, project, region, image, flags = [] }) {
  return ["run", ...(command === "deploy" ? ["deploy"] : ["services", "update"]), service, ...where({ project, region }), "--image", image, ...flags, "--quiet"];
}

const DESCRIBED = 'value(status.url,status.latestReadyRevisionName,metadata.annotations["run.googleapis.com/ingress"],metadata.annotations["run.googleapis.com/default-url-disabled"])';

export function describeArgs({ service, project, region }) {
  return ["run", "services", "describe", service, ...where({ project, region }), "--format", DESCRIBED];
}

export function servingArgs({ service, project, region }) {
  return ["run", "services", "describe", service, ...where({ project, region }), "--format", "value(status.traffic[].revisionName)"];
}

export function revisionsArgs({ service, project, region }) {
  return ["run", "revisions", "list", "--service", service, ...where({ project, region }), "--format", "value(metadata.name)"];
}

export function deleteRevisionArgs({ revision, project, region }) {
  return ["run", "revisions", "delete", revision, ...where({ project, region }), "--quiet"];
}

// --- The programs' environment ----------------------------------------------

/** What no child process is started with: the variables that ask for an identity token, and this action's own inputs and state. */
const NEVER_INHERITED = /^(ACTIONS_ID_TOKEN_REQUEST_(URL|TOKEN)$|INPUT_|STATE_)/;

function environment(env, drop) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || NEVER_INHERITED.test(name) || drop(name)) continue;
    out[name] = value;
  }
  return out;
}

/** For docker. The Actions cache token goes along only when the workflow asked for that cache. */
function dockerEnvironment(env, cache = false) {
  return environment(env, (name) => !cache && name === "ACTIONS_RUNTIME_TOKEN");
}

/** For gcloud: the deploy account's token and an empty settings folder, and nothing else that signs in or picks a target. */
function gcloudEnvironment(env, token, settings) {
  return {
    ...environment(env, (name) => name === "ACTIONS_RUNTIME_TOKEN" || /^(CLOUDSDK|GOOGLE|GCLOUD|GCP)_/.test(name)),
    CLOUDSDK_AUTH_ACCESS_TOKEN: token,
    CLOUDSDK_CONFIG: settings,
    CLOUDSDK_CORE_DISABLE_PROMPTS: "1",
  };
}

// --- Requests --------------------------------------------------------------

/** Runs `work` with a signal that fires after `ms`, and gives up then even if `work` ignores it. */
async function timed(ms, work) {
  const controller = new AbortController();
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("no answer in time"));
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** One request. Redirects are an error: a token is only ever sent to the host it was meant for. */
async function request(ctx, url, init, ms) {
  return timed(ms, async (signal) => {
    const answer = await ctx.fetch(url, { ...init, redirect: "error", signal });
    const text = await answer.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Not JSON: json stays null.
    }
    return { ok: answer.ok, status: answer.status, json, text };
  });
}

// Letters a token is made of. One that has anything else is not used and never printed.
const TOKEN_SHAPE = /^[A-Za-z0-9._~+/=-]{8,8192}$/;

const NO_IDENTITY = "This job cannot ask GitHub for an identity token. Add `permissions: id-token: write` to the workflow.";

/** Asks GitHub for this job's identity token, for one audience. The token is masked before it is returned. */
async function githubIdToken(ctx, audience, ms) {
  let url;
  try {
    url = new URL(ctx.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  } catch {
    throw new Stop(NO_IDENTITY);
  }
  url.searchParams.set("audience", audience);
  let answer;
  try {
    answer = await request(ctx, url.href, { headers: { authorization: `Bearer ${ctx.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`, accept: "application/json", "user-agent": USER_AGENT } }, ms);
  } catch (error) {
    throw new Stop(`GitHub did not answer when asked for this job's identity token (${reasonOf(error)}). Run the job again.`);
  }
  const token = answer.json && answer.json.value;
  if (!answer.ok || typeof token !== "string" || !TOKEN_SHAPE.test(token)) throw new Stop(`GitHub gave this job no identity token (${answer.status}). Run the job again.`);
  ctx.log.mask(token);
  return token;
}

// --- Sign-in at Google ------------------------------------------------------

/** What Google said about a refusal, in one line, with nothing of the request's secrets in it. */
function googleSaid(ctx, answer) {
  const doc = answer.json && typeof answer.json === "object" ? answer.json : {};
  const said =
    typeof doc.error_description === "string"
      ? doc.error_description
      : doc.error && typeof doc.error.message === "string"
        ? doc.error.message
        : typeof doc.error === "string"
          ? doc.error
          : answer.text;
  return oneLine(ctx.log.safe(said), 500) || "nothing";
}

/** What the job's identity token told Google, for the log of a refused sign-in. Never a token. */
function shownToGoogle(ctx, identity) {
  let claims = {};
  try {
    claims = JSON.parse(Buffer.from(identity.split(".")[1], "base64url").toString("utf8")) ?? {};
  } catch {
    // Not readable: the claims are shown as unknown.
  }
  const show = (value) => (typeof value === "string" || typeof value === "number" ? oneLine(ctx.log.safe(String(value))) : "unknown");
  return [
    "What this job showed Google:",
    `  audience: ${show(claims.aud)}`,
    `  repository_id: ${show(claims.repository_id)}`,
    `  repository_owner_id: ${show(claims.repository_owner_id)}`,
    `  ref: ${show(claims.ref)}`,
    `  event_name: ${show(claims.event_name)}`,
    `  provider: ${ctx.cfg.provider}`,
    `  service account: ${ctx.cfg.serviceAccount}`,
  ];
}

/** One of the two sign-in calls. Returns the token in `field`, already masked. */
async function googleToken(ctx, { url, headers = {}, body, field, identity, refused, settles = false }) {
  let answer;
  const { accountWaitMs, accountRetryMs } = ctx.timing;
  const giveUpAt = ctx.now() + accountWaitMs;
  let waited = false;
  for (let attempt = 1; ; attempt++) {
    try {
      answer = await request(
        ctx,
        url,
        { method: "POST", headers: { "content-type": "application/json", accept: "application/json", "user-agent": USER_AGENT, ...headers }, body: JSON.stringify(body) },
        ctx.timing.googleMs,
      );
    } catch (error) {
      throw new Stop(`Google did not answer the sign-in (${reasonOf(error)}). Run the job again.`);
    }
    if (settles && answer.status === 403 && ctx.now() + accountRetryMs <= giveUpAt) {
      if (!waited) ctx.log.info(`Google does not let this job act as ${ctx.cfg.serviceAccount} yet. A new rule can take a few minutes. Trying again for up to ${Math.round(accountWaitMs / 60_000)} minutes.`);
      waited = true;
      attempt = 0;
      await ctx.sleep(accountRetryMs);
      continue;
    }
    if (answer.ok || !retryable(answer.status) || attempt >= GOOGLE_TRIES) break;
    await ctx.sleep(ctx.timing.googleRetryMs);
  }
  if (answer.ok) {
    const token = answer.json && answer.json[field];
    if (typeof token !== "string" || !TOKEN_SHAPE.test(token)) throw new Stop("Google accepted the sign-in but sent no token this step can use. Run the job again.");
    ctx.log.mask(token);
    return token;
  }
  const said = `Google said: ${googleSaid(ctx, answer)}`;
  if (retryable(answer.status)) throw new Stop(`Google did not complete the sign-in (${answer.status}). Run the job again.`, [said]);
  throw new Stop(`${refused} (${answer.status}).`, [said, ...shownToGoogle(ctx, identity), "A new or changed rule can take up to 5 minutes to work. Run the job again before changing anything."]);
}

/** Signs the job in and returns the deploy account's token. */
async function signIn(ctx) {
  const { provider, serviceAccount } = ctx.cfg;
  const identity = await githubIdToken(ctx, `https://iam.googleapis.com/${provider}`, ctx.timing.oidcMs);
  const federated = await googleToken(ctx, {
    url: STS_URL,
    body: {
      audience: `//iam.googleapis.com/${provider}`,
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
      scope: PLATFORM_SCOPE,
      subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
      subjectToken: identity,
    },
    field: "access_token",
    identity,
    refused: "Google refused this job's sign-in",
  });
  return googleToken(ctx, {
    url: `${IAM_CREDENTIALS}${serviceAccount}:generateAccessToken`,
    headers: { authorization: `Bearer ${federated}` },
    body: { scope: [PLATFORM_SCOPE], lifetime: "3600s" },
    field: "accessToken",
    identity,
    refused: `Google would not let this job act as ${serviceAccount}`,
    settles: true,
  });
}

// --- Groundbox: the deploy report ------------------------------------------

const NOT_LINKED = "Not linked in Groundbox, so this deploy is not shown there.";

/** One try at POST /v1/deploys/report. Never throws. */
async function postReport(ctx, body, ms) {
  try {
    return await timed(ms, async () => {
      // Its own identity token, asked for Groundbox's deploy audience only. It is no use at Google.
      const token = await githubIdToken(ctx, ctx.cfg.api.audience, ms);
      const answer = await request(
        ctx,
        ctx.cfg.api.reportUrl,
        { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", "user-agent": USER_AGENT }, body: JSON.stringify(body) },
        ms,
      );
      if (answer.ok) return { kind: "ok" };
      const code = answer.json && answer.json.error && typeof answer.json.error.code === "string" ? answer.json.error.code : "";
      if (answer.status === 404 && code === "deploy_project_not_found") return { kind: "unlinked" };
      const why = `${answer.status}${code ? ` ${oneLine(ctx.log.safe(code), 60)}` : ""}`;
      // Groundbox has not seen the job start yet, is having a bad moment, or is asking callers to
      // slow down (429, which other jobs on the same machine can cause): worth another try.
      return { kind: answer.status >= 500 || answer.status === 429 || code === "job_not_seen_yet" ? "retry" : "drop", why };
    });
  } catch (error) {
    return { kind: "retry", why: reasonOf(error) };
  }
}

function reportBody(ctx, service, status, extra = {}) {
  const { project, region } = ctx.cfg;
  return { provider: "cloud_run", host_project_id: `projects/${project}/locations/${region}/services/${service}`, status, target: "production", sha: String(ctx.env.GITHUB_SHA ?? ""), ...extra };
}

function sayUnlinked(ctx, service) {
  ctx.log.info(ctx.cfg.services.length > 1 ? `${service}: ${NOT_LINKED}` : NOT_LINKED);
}

/** Tells Groundbox the deploy started. One try. Returns false when Groundbox said these reports are not for it. */
async function reportStarted(ctx, service) {
  const result = await postReport(ctx, reportBody(ctx, service, "started"), ctx.timing.reportStartMs);
  if (result.kind === "unlinked") {
    sayUnlinked(ctx, service);
    return false;
  }
  if (result.kind !== "ok") ctx.log.debug(`Groundbox was not told the deploy started (${result.why}). The deploy carries on.`);
  return result.kind !== "drop";
}

/**
 * Takes the values the workflow passed in `flags` and `build-args` out of a text that leaves the
 * job: gcloud quotes a value it could not read, and such a value can be a secret.
 */
function withoutValues(cfg, text) {
  let out = text;
  for (const line of [...cfg.flags, ...cfg.buildArgs]) {
    const at = line.indexOf("=");
    if (at < 0) continue;
    const value = line.slice(at + 1);
    for (const part of [value, ...value.split(",").map((each) => each.slice(each.indexOf("=") + 1))]) {
      if (part.length >= 6) out = out.split(part).join("***");
    }
  }
  return out;
}

/**
 * Tells Groundbox how one service ended. Tries again while Groundbox has not seen the job yet,
 * is down or does not answer, for a short while, then gives up with a debug line.
 */
async function reportEnd(ctx, service, outcome) {
  const body = outcome.ok
    ? reportBody(ctx, service, "succeeded", {
        ...(outcome.opens ? { url: outcome.opens } : {}),
        ...(outcome.revision ? { revision: outcome.revision } : {}),
        image: outcome.image,
      })
    : reportBody(ctx, service, "failed", { error: oneLine(withoutValues(ctx.cfg, ctx.log.safe(outcome.reason || "The deploy failed.")), 500) });
  const { reportTryMs, reportRetryMs, reportWindowMs } = ctx.timing;
  const began = ctx.now();
  for (;;) {
    const left = reportWindowMs - (ctx.now() - began);
    const result = await postReport(ctx, body, Math.max(1, Math.min(reportTryMs, left)));
    if (result.kind === "ok") return;
    if (result.kind === "unlinked") return sayUnlinked(ctx, service);
    if (result.kind === "drop") return ctx.log.debug(`Groundbox did not record this deploy (${result.why}).`);
    if (ctx.now() - began + reportRetryMs > reportWindowMs) {
      return ctx.log.debug(`Groundbox did not record this deploy (${result.why}). Gave up after ${Math.round(reportWindowMs / 1000)} seconds.`);
    }
    await ctx.sleep(reportRetryMs);
  }
}

// --- Programs --------------------------------------------------------------

/** Runs a program and passes its output to the log as it comes. `error` is the first line that starts `ERROR:`. */
async function stream(ctx, file, args, env) {
  let error = "";
  const see = (line) => {
    if (error === "" && line.startsWith("ERROR:")) error = line;
    ctx.log.child(line);
  };
  const relays = { stdout: lineRelay(see, ctx.log.scrub), stderr: lineRelay(see, ctx.log.scrub) };
  const result = await ctx.exec(file, args, { cwd: ctx.workspace, env, onOutput: (chunk, from) => relays[from].push(chunk) });
  relays.stdout.end();
  relays.stderr.end();
  return { code: result.code, failed: result.error, errorLine: error };
}

/** Runs a program, keeps what it prints, and shows its stderr. */
async function capture(ctx, file, args, env) {
  const result = await ctx.exec(file, args, { cwd: ctx.workspace, env });
  for (const line of plainText(result.stderr).split("\n")) if (line.trim() !== "") ctx.log.child(line);
  return result;
}

// --- docker ----------------------------------------------------------------

async function dockerLogin(ctx, token) {
  const host = ctx.cfg.image.split("/")[0];
  const result = await ctx.exec("docker", ["login", "-u", "oauth2accesstoken", "--password-stdin", `https://${host}`], { cwd: ctx.workspace, env: dockerEnvironment(ctx.env), input: token });
  if (result.error) throw new Stop(`docker could not be started (${reasonOf(result.error)}). This action needs docker on the runner.`);
  if (result.code !== 0) {
    for (const line of plainText(`${result.stdout}\n${result.stderr}`).split("\n")) if (line.trim() !== "") ctx.log.child(line);
    throw new Stop(`docker could not sign in to ${host}. Its message is above.`);
  }
  // For this action's last step, which signs out.
  saveState(ctx, "loggedIn", host);
}

/** Builds and pushes the image. Returns its digest. */
async function buildAndPush(ctx) {
  const { cfg, env, fs, log } = ctx;
  const metadataFile = path.join(env.RUNNER_TEMP || os.tmpdir(), `cloud-run-deploy-${randomBytes(8).toString("hex")}.json`);
  log.group(`Build and push ${cfg.image}:${cfg.tag}`);
  const result = await stream(ctx, "docker", buildArgs({ ...cfg, metadataFile }), dockerEnvironment(env, cfg.cacheScope !== ""));
  log.endGroup();
  if (result.failed) throw new Stop(`docker could not be started (${reasonOf(result.failed)}). This action needs docker on the runner.`);
  if (result.code !== 0) throw new Stop("The build or the push failed. The output of docker is above.");
  let digest;
  try {
    digest = JSON.parse(fs.readFileSync(metadataFile, "utf8"))["containerimage.digest"];
    fs.rmSync(metadataFile, { force: true });
  } catch {
    // Reported below.
  }
  if (typeof digest !== "string" || !PATTERNS.digest.test(digest)) throw new Stop("docker did not say which image it pushed (no digest), so nothing was deployed.");
  return digest;
}

// --- Cloud Run -------------------------------------------------------------

function httpsUrl(value) {
  return /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?(\/[A-Za-z0-9._~/-]*)?$/.test(value) && value.length <= 300 ? value : "";
}

/** The revisions that get some of a service's traffic. Empty when that cannot be read. */
async function servingRevisions(ctx, service, env) {
  const serving = await capture(ctx, "gcloud", servingArgs({ ...ctx.cfg, service }), env);
  return serving.code === 0 ? serving.stdout.split(/[;\s]+/).filter(Boolean) : [];
}

/**
 * Deletes the revisions of a service that serve no traffic, never the one just deployed.
 * Returns a sentence when it could not.
 */
async function removeOldRevisions(ctx, service, serving, newest, env) {
  const target = { ...ctx.cfg, service };
  if (serving.length === 0) return `no serving revision found for ${service}; leaving every revision`;
  const kept = [...serving, newest];
  const list = await capture(ctx, "gcloud", revisionsArgs(target), env);
  if (list.code !== 0) return `the revisions of ${service} could not be listed, so none was removed`;
  for (const revision of list.stdout.split(/\s+/).filter(Boolean)) {
    if (kept.includes(revision)) continue;
    // A name that is not a revision name is never handed to gcloud.
    if (!PATTERNS.revision.test(revision)) return `gcloud listed something that is not a revision name for ${service}, so it was not removed`;
    ctx.log.info(`removing ${revision}`);
    const removed = await stream(ctx, "gcloud", deleteRevisionArgs({ ...target, revision }), env);
    if (removed.code !== 0) return `the revision ${revision} could not be removed`;
  }
  return "";
}

/** Deploys one service. Never throws for a refusal by gcloud: the outcome says it. */
async function deployService(ctx, service, ref, env) {
  const { cfg, log } = ctx;
  const target = { ...cfg, service };
  // `opens` is the address a person can open: none when only a load balancer or the network reaches the service.
  const given = cfg.urls.get(service) ?? "";
  const outcome = { ok: false, url: given, opens: given, revision: "", image: ref, reason: "", idle: false };
  const command = cfg.command === "deploy" ? "gcloud run deploy" : "gcloud run services update";
  const deployed = await stream(ctx, "gcloud", deployArgs({ ...target, image: ref, flags: cfg.flags }), env);
  if (deployed.failed) {
    outcome.reason = `gcloud could not be started (${reasonOf(deployed.failed)}). This action needs gcloud on the runner.`;
    log.info(outcome.reason);
    return outcome;
  }
  if (deployed.code !== 0) {
    outcome.reason = `${command} failed.${deployed.errorLine ? ` ${deployed.errorLine}` : ""}`;
    return outcome;
  }
  const described = await capture(ctx, "gcloud", describeArgs(target), env);
  if (described.code === 0) {
    const [url = "", revision = "", ingress = "", disabled = ""] = plainText(described.stdout)
      .replace(/\n+$/, "")
      .split("\t")
      .map((each) => each.trim());
    if (given === "") {
      outcome.url = httpsUrl(url);
      const open = (ingress === "" || ingress === "all") && disabled.toLowerCase() !== "true";
      outcome.opens = open ? outcome.url : "";
      if (!open) log.info(`${service} does not answer at its run.app address, so no link is shown for it. Give its own address in \`urls\`.`);
    }
    outcome.revision = PATTERNS.revision.test(revision) ? revision : "";
  } else {
    log.warning(`${service} was deployed, but its URL could not be read.`);
  }
  // gcloud succeeds when a service's traffic is held on an older revision, as after a rollback:
  // the new one is then made and gets nothing. Say so.
  const serving = await servingRevisions(ctx, service, env);
  if (outcome.revision && serving.length > 0 && !serving.includes(outcome.revision)) {
    outcome.idle = true;
    log.warning(`${service} was deployed, but the new revision ${outcome.revision} is serving no traffic. The service's traffic is held on another revision: move it in Cloud Run.`);
  }
  if (cfg.removeOld) {
    const problem = await removeOldRevisions(ctx, service, serving, outcome.revision, env);
    if (problem) {
      outcome.reason = `Deployed, but ${problem}.`;
      log.info(outcome.reason);
      return outcome;
    }
  }
  outcome.ok = true;
  return outcome;
}

// --- What the step leaves behind --------------------------------------------

function saveState(ctx, name, value) {
  if (ctx.env.GITHUB_STATE) ctx.fs.appendFileSync(ctx.env.GITHUB_STATE, `${name}=${value}\n`);
}

function writeOutputs(ctx, values) {
  try {
    if (!ctx.env.GITHUB_OUTPUT) return;
    ctx.fs.appendFileSync(
      ctx.env.GITHUB_OUTPUT,
      Object.entries(values)
        .map(([name, value]) => `${name}=${value}\n`)
        .join(""),
    );
  } catch (error) {
    ctx.log.debug(`The outputs were not written (${reasonOf(error)}).`);
  }
}

function writeSummary(ctx, ref, results) {
  const rows = results.map(({ service, outcome }) => (outcome.ok ? `| ${service} | ${outcome.idle ? "deployed, serving no traffic" : "deployed"} | ${outcome.opens} |` : `| ${service} | FAILED | |`));
  try {
    if (ctx.env.GITHUB_STEP_SUMMARY) ctx.fs.appendFileSync(ctx.env.GITHUB_STEP_SUMMARY, [`Image: \`${ref}\``, "", "| Service | Result | URL |", "| --- | --- | --- |", ...rows, ""].join("\n"));
  } catch (error) {
    ctx.log.debug(`The job summary was not written (${reasonOf(error)}).`);
  }
}

// --- The step --------------------------------------------------------------

/** What has to be true of the run itself before anything is sent anywhere. */
function checkRun(ctx) {
  const { cfg, env } = ctx;
  if (!ALLOWED_EVENTS.includes(env.GITHUB_EVENT_NAME ?? "")) throw new Stop("This action deploys on push and workflow_dispatch only.");
  if (cfg.productionBranch !== "" && env.GITHUB_REF !== `refs/heads/${cfg.productionBranch}`) {
    throw new Stop(`This workflow deploys ${cfg.productionBranch} only. This run is on ${oneLine(env.GITHUB_REF || "an unknown ref")}.`);
  }
  // gcloud on Windows is a .cmd file, which only a shell can start.
  if (ctx.platform === "win32") throw new Stop("This action does not run on Windows. Use a Linux runner (`runs-on: groundbox`).");
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) throw new Stop(NO_IDENTITY);
}

async function deploy(ctx) {
  const { env, fs, log } = ctx;
  // The services Groundbox was told about, and how each ended.
  const reporting = [];
  const results = [];
  let failure = "";
  let settings = null;
  try {
    ctx.cfg = readInputs(env);
    const { cfg } = ctx;
    checkRun(ctx);

    if (cfg.report) for (const service of cfg.services) if (await reportStarted(ctx, service)) reporting.push(service);

    log.info(`Signing in to Google as ${cfg.serviceAccount}.`);
    const token = await signIn(ctx);
    log.info("Signed in with this job's GitHub identity. No Google key was used.");

    const image = `${cfg.image}:${cfg.tag}`;
    let digest = "";
    if (cfg.build) {
      await dockerLogin(ctx, token);
      digest = await buildAndPush(ctx);
      log.info(`Pushed ${image} (${digest}).`);
    }
    // What this call built is deployed by its digest: a tag can be moved.
    const ref = digest ? `${cfg.image}@${digest}` : image;

    if (cfg.services.length > 0) {
      settings = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), "cloud-run-deploy-gcloud-"));
      const gcloudEnv = gcloudEnvironment(env, token, settings);
      // Every service is tried, so one bad service does not leave the others on the old image.
      for (const service of cfg.services) {
        log.group(service);
        results.push({ service, outcome: await deployService(ctx, service, ref, gcloudEnv) });
        log.endGroup();
      }
      writeSummary(ctx, ref, results);
    }

    const first = results[0]?.outcome;
    writeOutputs(ctx, { image, ...(digest ? { digest } : {}), ...(first?.url ? { url: first.url } : {}), ...(first?.revision ? { revision: first.revision } : {}) });

    const failed = results.filter(({ outcome }) => !outcome.ok).map(({ service }) => service);
    if (failed.length === 0) return 0;
    log.error(`Deploy failed for: ${failed.join(" ")}`);
    return 1;
  } catch (error) {
    const known = error instanceof Stop;
    failure = known ? error.message : `The deploy step ran into a problem of its own: ${reasonOf(error)}`;
    log.error(failure);
    for (const detail of known ? error.details : []) log.info(detail);
    const said = known ? error.details.find((detail) => detail.startsWith("Google said:")) : undefined;
    if (said) failure = `${failure} ${said}`;
    return 1;
  } finally {
    try {
      if (settings) fs.rmSync(settings, { recursive: true, force: true });
    } catch {
      // The runner empties its temp folder anyway.
    }
    // Best effort: nothing here changes the result.
    for (const service of reporting) {
      const outcome = results.find((each) => each.service === service)?.outcome ?? { ok: false, reason: failure };
      try {
        await reportEnd(ctx, service, outcome);
      } catch (error) {
        log.debug(`Groundbox did not record this deploy (${reasonOf(error)}).`);
      }
    }
  }
}

/** The action's last step: signs docker out, if this action signed it in. Never fails. */
async function signOut(ctx) {
  const host = String(ctx.env.STATE_loggedIn ?? "");
  if (!PATTERNS.registry.test(host)) return 0;
  try {
    const result = await ctx.exec("docker", ["logout", host], { cwd: ctx.cwd, env: dockerEnvironment(ctx.env) });
    if (result.code !== 0) ctx.log.debug(`docker did not sign out of ${host}.`);
  } catch (error) {
    ctx.log.debug(`docker did not sign out of ${host} (${reasonOf(error)}).`);
  }
  return 0;
}

/**
 * Both runs of the action: the step itself, and its post step. Returns the exit code.
 *
 * deps: env, fetch, exec(file, args, { cwd, env, input, onOutput(chunk, "stdout" | "stderr") }),
 * fs, now(), sleep(ms), write(text), platform, cwd, timing.
 */
export async function run(deps) {
  const ctx = {
    env: deps.env,
    fetch: deps.fetch,
    exec: deps.exec,
    fs: deps.fs ?? nodeFs,
    now: deps.now ?? (() => Date.now()),
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    timing: { ...DEFAULT_TIMING, ...(deps.timing ?? {}) },
    platform: deps.platform ?? process.platform,
    cwd: deps.cwd ?? process.cwd(),
    log: createLog(deps.write),
    cfg: null,
    workspace: null,
  };
  if (ctx.env.STATE_isPost === "true") return signOut(ctx);
  // First of all: without it the post step would deploy a second time.
  saveState(ctx, "isPost", "true");
  ctx.workspace = ctx.env.GITHUB_WORKSPACE || ctx.cwd;
  ctx.log.hide(ctx.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
  ctx.log.hide(ctx.env.ACTIONS_RUNTIME_TOKEN);
  return deploy(ctx);
}

/**
 * Runs a program and waits for it. Never through a shell: the arguments go to the program as
 * they are. `input` is written to its stdin. With `onOutput` its output is passed on as it
 * comes; without, it is kept (the start of it, up to a limit) and returned.
 *
 * A program can end while something it started still holds its output open. Then the output is
 * waited for a short while and let go, so the step ends when the program does.
 */
export function execProgram(file, args, options = {}) {
  return new Promise((resolve) => {
    const kept = { stdout: [], stderr: [] };
    const size = { stdout: 0, stderr: 0 };
    let child;
    try {
      child = spawn(file, args, { cwd: options.cwd, env: options.env, shell: false, stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: "", error });
      return;
    }
    for (const from of ["stdout", "stderr"]) {
      child[from].on("data", (chunk) => {
        if (options.onOutput) return options.onOutput(chunk, from);
        if (size[from] >= CAPTURE_LIMIT) return;
        kept[from].push(chunk);
        size[from] += chunk.length;
      });
    }
    let done = false;
    let grace = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(grace);
      resolve({ stdout: Buffer.concat(kept.stdout).toString("utf8"), stderr: Buffer.concat(kept.stderr).toString("utf8"), ...result });
    };
    child.on("error", (error) => finish({ code: null, error }));
    child.on("close", (code) => finish({ code }));
    child.on("exit", (code) => {
      if (done) return;
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ code });
      }, options.exitGraceMs ?? EXIT_GRACE_MS);
    });
    if (options.input !== undefined) {
      // A program that ends without reading its input is judged by its exit code.
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
    }
  });
}

function runDirectly() {
  try {
    return nodeFs.realpathSync(process.argv[1]) === nodeFs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (runDirectly()) {
  process.exitCode = await run({
    env: process.env,
    fetch: (url, init) => fetch(url, init),
    exec: execProgram,
    fs: nodeFs,
    write: (text) => process.stdout.write(text),
    cwd: process.cwd(),
  });
}
