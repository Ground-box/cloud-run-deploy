# cloud-run-deploy

Build an image on a Groundbox runner, push it to Artifact Registry and deploy it to Cloud Run.

Groundbox stores no Google key. The job signs in to Google with its GitHub identity and gets a token for one service account that lasts up to an hour. You decide at Google what that account may do.

```yaml
name: Deploy web to Cloud Run

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read
  id-token: write

concurrency:
  group: cloud-run-acme-prod-us-central1-web
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: groundbox
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: Ground-box/cloud-run-deploy@v1
        with:
          workload-identity-provider: projects/123456789012/locations/global/workloadIdentityPools/groundbox/providers/github-987654321
          service-account: gbx-web-7983daf5@acme-prod.iam.gserviceaccount.com
          project: acme-prod
          region: us-central1
          service: web
          image: us-central1-docker.pkg.dev/acme-prod/apps/web
          production-branch: main
```

`@v1` follows our releases. To pin one release, put its commit in place of `v1`, with the version beside it:

```yaml
- uses: Ground-box/cloud-run-deploy@<commit> # v1.x.y
```

## Before you start

- A Cloud Run service that exists. The default command, `gcloud run services update`, does not create one.
- An Artifact Registry Docker repository for the image.
- A sign-in rule at Google (a workload identity provider) that takes your repository's jobs, and a service account those jobs may act as.
- `permissions: id-token: write` in the workflow, and `actions/checkout` before this step.
- A Linux runner with `docker` and `gcloud` on it. Groundbox's Linux runners have both.

Groundbox can write the Google commands and this workflow with your own ids in them, on the **Deploys** page of the dashboard. Guide: https://groundbox.dev/docs/deploys/cloud-run

## What the deploy account can do

With the commands Groundbox shows, a job on that branch of that repository can:

- change any setting of this one service, and delete it;
- call the service, and open a shell on its running instances;
- read its settings, including environment values;
- run any code as the account the service runs as;
- read and overwrite every image in that Artifact Registry repository.

A token lasts up to an hour and cannot be taken back. To cut access at once, delete the deploy account.

Never give a role to the whole pool, or to a group picked by an attribute.

Any workflow on that branch of that repository can sign in as this account, not only the file above. Protect the branch in GitHub. With a rule of your own, what a job can do is whatever you granted.

## What you are trusting

Groundbox runs the machine your job runs on, and publishes this action. Depending on which Groundbox GitHub App is installed, it also has access to your repository.

Code in your job, your build's tools and other steps included, can also use the sign-in: any step of a job with `id-token: write` can ask GitHub for an identity token of its own. What limits a job is what you granted at Google.

## Inputs

| Input                        | Default                     | What it is                                                                                                                     |
| ---------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `workload-identity-provider` | required                    | `projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`                                         |
| `service-account`            | required                    | The service account the job deploys as.                                                                                        |
| `project`                    | required                    | Google Cloud project id.                                                                                                       |
| `region`                     | required                    | Cloud Run region, like `us-central1`.                                                                                          |
| `image`                      | required                    | Artifact Registry image, without a tag: `<location>-docker.pkg.dev/<project>/<repository>/<name>`.                             |
| `service`                    | empty                       | Service name, or several separated by spaces or new lines. Empty: build and push only.                                         |
| `urls`                       | empty                       | The addresses people open, one `<service>=https://<address>` per line. Empty: the run.app address, if the service answers there. |
| `build`                      | `true`                      | `false`: deploy `<image>:<tag>` as it is.                                                                                      |
| `tag`                        | the commit                  | Image tag.                                                                                                                     |
| `dockerfile`                 | `<context>/Dockerfile`      | A path inside the checkout.                                                                                                    |
| `context`                    | `.`                         | The build folder, inside the checkout.                                                                                         |
| `build-args`                 | empty                       | One `KEY=VALUE` per line.                                                                                                      |
| `platforms`                  | the runner's own            | For example `linux/amd64`, or several separated by commas. On an arm runner, set `linux/amd64` for Cloud Run.                  |
| `cache-scope`                | empty                       | Empty: a Groundbox runner caches layers by itself. Set: use the GitHub Actions cache under this name (see below).              |
| `command`                    | `update`                    | `update`: `gcloud run services update`. `deploy`: `gcloud run deploy`, which can create a service.                             |
| `flags`                      | empty                       | More `gcloud` arguments, one per line, each `--name` or `--name=value`.                                                        |
| `remove-old-revisions`       | `false`                     | `true`: after a deploy, delete the revisions that serve no traffic. The account needs permission to list and delete revisions. |
| `production-branch`          | empty                       | When set, the action stops on any other ref. Empty: any branch or tag.                                                         |
| `report`                     | `true`                      | Tell Groundbox about the deploy. Never fails the job.                                                                          |
| `api-url`                    | `https://api.groundbox.dev` | Groundbox's API. Must be https.                                                                                                |

`flags` does not take `--project`, `--region`, `--image`, `--format`, `--account`, `--impersonate-service-account`, `--access-token-file`, `--flags-file`, `--configuration`, `--tag`, `--no-traffic`, `--to-revisions`, `--to-latest`, `--source`, `--async`, `--regions`, `--platform`, `--cluster`, `--cluster-location`, `--kubeconfig`, `--context` or `--namespace`, nor a shortened form of one. No shell reads a line, so write it without quotes:

```yaml
flags: |
  --update-env-vars=GREETING=hello,MODE=live
  --memory=1Gi
```

`cache-scope` needs a Docker builder that can save a cache. If yours cannot, add `docker/setup-buildx-action` before this step.

Keep `.git` and any secret files out of the build context with a `.dockerignore`. What is in the image can be read by anyone who can pull it.

## Outputs

| Output     | What it is                                  |
| ---------- | ------------------------------------------- |
| `image`    | `<image>:<tag>`                             |
| `digest`   | `sha256:…`, when this call built the image. |
| `url`      | The first service's address from `urls`, or its run.app URL. |
| `revision` | The first service's latest ready revision.  |

## What it does

1. Checks every input, the event (`push` or `workflow_dispatch`) and, if you set one, the branch.
2. Tells Groundbox the deploy started.
3. Signs in to Google (see below).
4. `docker login`, then `docker buildx build --push`, unless `build` is `false`.
5. For each service: `gcloud run services update` (or `gcloud run deploy`) with the image, by its digest when this call built it. Then it reads the URL. Every service is tried. The step fails if any one failed.
6. Writes the outputs and, for a deploy, the job summary. Tells Groundbox how it ended.
7. At the end of the job, `docker logout`.

## How sign-in works

1. The job asks GitHub for an identity token for your sign-in rule. GitHub signs it. It says which repository and branch the job is for.
2. The action sends it to Google (`sts.googleapis.com`), which checks it against your rule.
3. With the answer, the action asks Google (`iamcredentials.googleapis.com`) for a token for your service account that lasts an hour.

The action keeps these tokens in memory and hides them in the log. It hands the last one to `docker login` on stdin and to `gcloud` in its environment. It does not put one on a command line, in an output or in the job's environment. `docker login` keeps the registry sign-in in the runner's Docker settings until the end of the job, so later steps of the same job can use it.

When Google refuses, the log shows what Google said and what the job showed it: the audience, repository id, owner id, ref and event. A new or changed rule can take up to 5 minutes to work: the action waits up to 3 minutes for the service account to let the job in before it fails.

## What Groundbox is told

When a deploy starts and how it ends: the Google Cloud project, region and service, the commit, and then the URL, revision and image, or the error message. No Google token. The report is signed with a GitHub identity token made out to Groundbox, not to your Google sign-in rule. A service that is not linked in Groundbox is not shown, and `report: false` sends nothing.

No dependencies: `deploy.mjs` is plain Node. Tests: `npm test`.
