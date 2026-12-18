# Service Lifecycle: start / stop / restart

These three commands manage the lifecycle of the services defined in your `.cork-kube-config`. They are the commands you will use most frequently and map directly to the docker-compose workflow:

| docker-compose | cork-kube |
|---|---|
| `docker compose up` | `cork-kube start <env> --all` |
| `docker compose down` | `cork-kube stop <env> --all` |
| `docker compose restart <service>` | `cork-kube restart <env> -s <service>` |

Under the hood:
- `start` renders each service's kustomize template and applies it to the cluster. With `--all`, if secrets are defined, it creates or updates them first. If a secret fails to deploy, `start` stops before deploying services.
- `stop` deletes those Kubernetes resources from the cluster (Deployments, StatefulSets, Services, Jobs, DaemonSets).
- `restart` issues a rolling restart, replacing pods one at a time with no downtime (Deployments and StatefulSets only).

`start`, `stop` and `restart` accept `-p <project>` or `-c <config>` to identify the project, and an environment name as the first argument.

Each of them also requires a target: exactly one of `-s <service>`, `-g <group>` or `-a, --all`. Acting on every service is opt-in, so running one of these commands without a target is an error.

## Commands

- [start](#start) — Start services (alias: `up`)
- [stop](#stop) — Stop services (alias: `down`)
- [restart](#restart) — Rolling restart services
- [list services](#list-services) — List all services
- [list groups](#list-groups) — List service groups and their services
- [list versions](#list-versions) — List a project's versions in the cork-build-registry

---

## start

Start services for an environment. Equivalent to `docker compose up`.

```bash
cork-kube start <env> [options]
# alias:
cork-kube up <env> [options]
```

**Arguments:**

| Argument | Description |
|---|---|
| `<env>` | The environment to start |

**Options:**

| Flag | Description |
|---|---|
| `-c, --config <config>` | Path to config file |
| `-p, --project <project>` | Project name |
| `-s, --service <name>` | Start only a specific service |
| `-g, --group <name>` | Start only a specific group of services |
| `-a, --all` | Start all services. Also deploys secrets, if defined. |
| `-r, --redeploy` | Delete the service before redeploying. Forces a clean restart. |
| `-d, --debug` | Debug mode — prints what would happen without applying anything |
| `--ignore-source-mounts` | Skip source mounts even if they are defined in the config |
| `--no-secrets` | Skip deploying secrets, even if they are defined in the config |
| `--ignore-secret-errors` | Report secret deploy failures as warnings and continue deploying services |

**Examples:**

```bash
# Start all services
cork-kube start -p my-project local-dev --all

# Start a specific service
cork-kube start -p my-project local-dev -s my-api

# Start all services in the backend group
cork-kube start -p my-project local-dev -g backend

# Force a clean redeploy of a service
cork-kube start -p my-project local-dev -s my-api -r

# Debug — see what would be deployed without applying
cork-kube start -p my-project local-dev --all -d
```

---

## stop

Stop services for an environment. Deletes Kubernetes resources from the cluster. Equivalent to `docker compose down`.

```bash
cork-kube stop <env> [options]
# alias:
cork-kube down <env> [options]
```

**Arguments:**

| Argument | Description |
|---|---|
| `<env>` | The environment to stop |

**Options:**

| Flag | Description |
|---|---|
| `-c, --config <config>` | Path to config file |
| `-p, --project <project>` | Project name |
| `-s, --service <service>` | Stop only a specific service |
| `-g, --group <group>` | Stop only a specific group of services |
| `-a, --all` | Stop all services |
| `-v, --volumes` | Requires `--all`. Also remove PersistentVolumeClaims and unbound PersistentVolumes. **Only allowed on docker-desktop** — too destructive for shared cluster contexts. |

**Examples:**

```bash
# Stop all services
cork-kube stop -p my-project local-dev --all

# Stop a single service
cork-kube stop -p my-project local-dev -s my-database

# Stop all services and remove persistent volumes (local dev only)
cork-kube stop -p my-project local-dev --all -v
```

---

## restart

Perform a rolling restart of services. Unlike `stop` followed by `start`, a rolling restart replaces pods gradually so the service remains available throughout. This only applies to **Deployments** and **StatefulSets** — Jobs and DaemonSets are not restarted.

Use this when you want to pick up a config change or a new image without taking the service offline.

```bash
cork-kube restart <env> [options]
```

**Arguments:**

| Argument | Description |
|---|---|
| `<env>` | The environment to restart |

**Options:**

| Flag | Description |
|---|---|
| `-c, --config <config>` | Path to config file |
| `-p, --project <project>` | Project name |
| `-s, --service <service>` | Restart only a specific service |
| `-g, --group <group>` | Restart only a specific group of services |
| `-a, --all` | Restart all services |

**Examples:**

```bash
# Rolling restart all services in staging
cork-kube restart -p my-project staging --all

# Restart a single service
cork-kube restart -p my-project staging -s my-api

# Restart all services in the backend group
cork-kube restart -p my-project staging -g backend
```

---

## list services

List all services defined in your `.cork-kube-config`. These are the names you can pass to `-s`.

```bash
cork-kube list services [options]
```

**Options:**

| Flag | Description |
|---|---|
| `-p, --project <project>` | Project name. Defaults to the `.cork-kube-config` in the current directory |
| `-v, --verbose` | Include the path, groups, templates and environments of each service, and where it is ignored |

**Example:**

```bash
cork-kube list services -p my-project -v
```

```
my-api
  path: k8s/my-api
  groups: backend, debug (local-dev)
  templates: default
  environments: local-dev, staging
my-frontend
  path: k8s/my-frontend
  groups: frontend
  environments: local-dev
  ignored: local-dev
```

`environments` lists the environments with service-specific overrides, not every environment the service can be deployed to. Properties that are not set are left out.

---

## list groups

List the groups defined in your `.cork-kube-config`, with the services in each group underneath. These are the names you can pass to `-g`.

```bash
cork-kube list groups [options]
```

**Options:**

| Flag | Description |
|---|---|
| `-p, --project <project>` | Project name. Defaults to the `.cork-kube-config` in the current directory |

**Example:**

```bash
cork-kube list groups -p my-project
```

```
backend
  my-api
  my-worker
debug
  my-api (local-dev)
frontend
  my-frontend
```

Groups set by a `serviceTemplate` are included. If a service is only in a group for certain environments, those environments are shown in parentheses. Services without a group are not listed.

---

## list versions

List the versions of a project registered in the [cork-build-registry](https://github.com/ucd-library/cork-build-registry). Semver versions (a leading `v` and pre-releases are allowed) are listed newest first, followed by any non-semver versions such as `main` or `sandbox`, in registry order. By default only the newest 3 semver versions are shown.

This uses your local cork-build-registry checkout. If none is configured, you are asked for its location and it is saved (same as `cork-kube build register-release`; change it later with `cork-kube build set-config -r <dir>`). The checkout is always updated with `git pull --ff-only` first, and the command exits if the pull fails.

```bash
cork-kube list versions [project] [options]
```

**Arguments:**

| Argument | Description |
|---|---|
| `project` | Registry project name. Defaults to the repo name of the current directory's git origin |

**Options:**

| Flag | Description |
|---|---|
| `-a, --all` | Show all semver versions, not just the newest 3 |
| `-v, --verbose` | Include the dependency versions of each build |

**Example:**

```bash
cork-kube list versions fin
```

```
2.16.0
2.15.1
2.15.0
sandbox
(27 more, use --all)
```
