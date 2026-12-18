# cork-kube

A CLI for releasing, building and deploying UC Davis Library projects on Google Cloud and Kubernetes.

## Overview

cork-kube wraps `gcloud`, `kubectl`, `gh` and Docker in one project-oriented workflow. It covers the full release lifecycle:

1. **Tag** a version of a source repository.
2. **Register** that version, and the versions of its dependencies, in the build registry.
3. **Build** the version's Docker images on Google Cloud Build and push them to Google Artifact Registry.
4. **Deploy** those images to a Kubernetes (GKE) cluster using [Kustomize](https://kustomize.io) templates.  Alternatively you 
can deploy the images to a docker compose cluster (manually).

```
source repo ──tag──> cork-build-registry ──build──> Artifact Registry ──deploy──> Kubernetes
  (.cork-build)        (versions + deps)            (images)             (.cork-kube-config)
```

Three pieces of configuration drive this workflow:

| Config | Lives in | Defines |
|---|---|---|
| `.cork-build` | Root of the source repository | The images the repository produces and how to build them |
| [cork-build-registry](https://github.com/ucd-library/cork-build-registry) | Central GitHub repository | Which projects and versions can be built, and their dependency versions |
| `.cork-kube-config` | The deployment repository (usually `<project>-deployment`) | Environments (GCP project, cluster), services (Kustomize templates) and secrets |

Building and deploying are separate steps. Build a version once, then deploy it to as many environments as you need.

### Installation

```bash
npm install -g @ucd-lib/cork-kube
```

Prerequisites: [gcloud](https://cloud.google.com/sdk/docs/install), [kubectl](https://kubernetes.io/docs/tasks/tools/), the [GitHub CLI](https://cli.github.com) (`gh`, for tagging), and Docker (for local builds).

## Quickstart

The full path from code to a running deployment:

```bash
# 1. Register the repo (one time)
#    - add a .cork-build file to the root of the source repo
#    - add repositories/my-project.json to the cork-build-registry and commit to main
#    See docs/release.md#registering-a-repository

# 2. Tag a release: tags the latest commit on main
cork-kube build tag-release main 1.2.3

# 3. Register the release and its dependency versions in the cork-build-registry
cork-kube build register-release 1.2.3

# 4. Build the images on Google Cloud Build
cork-kube build gcb -p my-project -v 1.2.3

# 5. Deploy
#    register the deployment config (one time per machine)
cork-kube project set -c /path/to/my-project-deployment/.cork-kube-config

#    point gcloud + kubectl at the environment's cluster (alias: init)
cork-kube activate -p my-project prod

#    deploy secrets from Google Cloud Secret Manager, then start the services
cork-kube secrets deploy -p my-project prod
cork-kube start -p my-project prod --all
```

The git tag and the registry version must match exactly, because the build clones the repository at `--branch <version>`. Registry versions normally have no `v` prefix (`1.2.3`, not `v1.2.3`).

Step 5 assumes the deployment's Kustomize templates reference the new image version. See [Project Config](docs/project-config.md) for how environments and services are configured.

---

## Tagging and registering

A version is buildable only after it is tagged in git and registered in the [cork-build-registry](https://github.com/ucd-library/cork-build-registry).

- **Register the repository (one time).** Add a `.cork-build` file to the source repository. Then add a `repositories/<project>.json` file to the registry that lists the repository URL, its dependencies and its builds.
- **Tag.** `tag-release` tags the latest commit on a branch through the GitHub API. It shows the commit and the previous tag, then asks for confirmation.
- **Register the release.** `register-release` adds the version to the project's registry file. It starts from the dependency versions of the last release, asks you to keep, update or remove each one, then commits and pushes the change to the registry. It uses a local checkout of the registry, set with `build set-config -r`.

Full details: [Releases: tagging and registering](docs/release.md)

| Command | Description |
|---|---|
| [`cork-kube build tag-release <branch> <tag>`](docs/release.md#build-tag-release) | Tag the latest commit on a branch with a version tag |
| [`cork-kube build register-release <version>`](docs/release.md#build-register-release) | Register a release build, with dependency versions, in the cork-build-registry |
| [`cork-kube build list`](docs/build.md#build-list) | List registered projects and versions |

## Building

`build gcb` is the normal way to build a release. It submits a build job to Google Cloud Build. The job clones the source at the registered version, builds each image in `.cork-build` with layer caching, and pushes the images to Artifact Registry. Use `--depth ALL` to also build the project's registered dependencies.

`build exec` runs the same build locally. By default it is a development build tagged for a local dev registry and is not pushed. Add `--production` (`-m`) to use the real registry names and push. To build from a local working copy instead of the remote repository, register it with `build register-local-repo`.

Every built image includes build provenance (git remote, commit, tag, branch) in `/cork-build-info/<image>.json`, plus Docker labels.

Full details: [Build](docs/build.md)

| Command | Description |
|---|---|
| [`cork-kube build gcb`](docs/build.md#build-gcb) | Submit a build to Google Cloud Build |
| [`cork-kube build exec`](docs/build.md#build-exec) | Run a local Docker build |
| [`cork-kube build set-env <path>`](docs/build.md#build-set-env) | Write built image tags to an env file |
| [`cork-kube build validate`](docs/build.md#build-validate) | Validate a project's image configuration |
| [`cork-kube build register-local-repo <dir>`](docs/build.md#build-register-local-repo) | Use a local git repo for development builds |
| [`cork-kube build set-config`](docs/build.md#build-set-config) | Configure build settings (GCB project, registry location, registries) |
| [`cork-kube build show-config`](docs/build.md#build-show-config) | Show current build configuration |

## Deploying

Deployments are driven by the project's [`.cork-kube-config`](docs/project-config.md). It defines each environment (GCP project, cluster, namespace), the secrets to load from Google Cloud Secret Manager, and the services, which are Kustomize templates with per-environment overlays.

The deploy flow:

1. **`project set`**: register the config file once per machine. After that, refer to the project by name with `-p`. You can also set the GCP account expected for the project.
2. **`activate`** (alias `init`): point `gcloud` and `kubectl` at the environment's project and cluster. Most commands do this automatically. Run it yourself before using raw `kubectl`, and use `status` to check where you're pointed.
3. **`secrets deploy`**: create or update the environment's Kubernetes secrets. `start --all` also deploys secrets before deploying services.
4. **`start` / `stop` / `restart`**: apply or remove services, or roll pods, for an environment. Each requires a target: `-a` (`--all`) for all services, or `-s` / `-g` for individual services or groups.

| Command | Description |
|---|---|
| [`cork-kube project set`](docs/project.md#project-set) | Register a project config file; set GCP account, kubeconfig or local dev registry |
| [`cork-kube project list`](docs/project.md#project-list) | List registered projects |
| [`cork-kube project show`](docs/project.md#project-show) | Show a project's settings |
| [`cork-kube activate <env> [role]`](docs/activate.md#activate) | Set gcloud and kubectl to the project environment (alias: `init`) |
| [`cork-kube status`](docs/activate.md#status) | Show the active gcloud and kubectl configuration |
| [`cork-kube secrets deploy <env>`](docs/secrets.md#secrets-deploy) | Create or update secrets from Google Cloud Secret Manager |
| [`cork-kube start <env>`](docs/service-lifecycle.md#start) | Start services for an environment; requires `-s`, `-g` or `--all` (alias: `up`) |
| [`cork-kube stop <env>`](docs/service-lifecycle.md#stop) | Stop services for an environment; requires `-s`, `-g` or `--all` (alias: `down`) |
| [`cork-kube restart <env>`](docs/service-lifecycle.md#restart) | Rolling restart of services (Deployments and StatefulSets only) |

---

## Other operations

### Pods

Work with running pods by service name, without looking up pod names. Details: [Pod](docs/pod.md)

| Command | Description |
|---|---|
| [`cork-kube pod exec <env> <service>`](docs/pod.md#pod-exec) | Open a shell or run a command in a running pod |
| [`cork-kube pod logs <env> <service>`](docs/pod.md#pod-logs) | Follow logs from a running pod |
| [`cork-kube pod port-forward <env> <service> <ports>`](docs/pod.md#pod-port-forward) | Forward a local port to a pod |

### Secrets

Inspect and clean up secrets beyond `secrets deploy`. Details: [Secrets](docs/secrets.md)

| Command | Description |
|---|---|
| [`cork-kube secrets list <env>`](docs/secrets.md#secrets-list) | List the project's secrets and their state in the cluster |
| [`cork-kube secrets prune <env>`](docs/secrets.md#secrets-prune) | Remove secrets in the namespace that are no longer in the config |

### Kubeconfig roles

Create limited-access roles (e.g. for CI or maintainers) and their kubeconfig files. Details: [Kubeconfig](docs/kubeconfig.md)

| Command | Description |
|---|---|
| [`cork-kube kubeconfig generate <env>`](docs/kubeconfig.md#kubeconfig-generate) | Create a role with limited access and its kubeconfig |
| [`cork-kube kubeconfig list`](docs/kubeconfig.md#kubeconfig-list) | List kubeconfig roles for a project |

### Kustomize templates

The low-level commands behind `start`. `start` runs `apply` for each service. Use these for fine-grained control or outside a project config. Details: [Apply](docs/apply.md), [Edit / Overlays](docs/edit-overlay.md)

| Command | Description |
|---|---|
| [`cork-kube apply <dir>`](docs/apply.md) | Render and apply a kustomize template |
| [`cork-kube edit <dir>`](docs/edit-overlay.md#edit) | Edit YAML values in a template via jsonpath |
| [`cork-kube create-overlay <dir> <name>`](docs/edit-overlay.md#create-overlay) | Scaffold a new kustomize overlay |

### Network

Generate NetworkPolicy templates that deploy as project services. Details: [Network](docs/network.md)

| Command | Description |
|---|---|
| [`cork-kube network ns-isolation`](docs/network.md#network-ns-isolation) | Write a default policy that isolates all services to the project namespace, and add it to the project config |

### Listing

| Command | Description |
|---|---|
| [`cork-kube list services`](docs/service-lifecycle.md#list-services) | List all services in a project config |
| [`cork-kube list groups`](docs/service-lifecycle.md#list-groups) | List service groups and the services in each group |
| [`cork-kube list versions`](docs/service-lifecycle.md#list-versions) | List a project's versions in the cork-build-registry |
| `cork-kube version` | Show the cork-kube version |

### Dashboard (deprecated)

The `dashboard` commands are deprecated in favor of [Headlamp](https://headlamp.dev). See the [dashboard docs](docs/dashboard.md#getting-headlamp).
