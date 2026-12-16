# cork-kube kubeconfig

Role kubeconfigs give people and services only the cluster access they need. Each role has its own service account, limited to the project's namespace, and its own kubeconfig file:

```
~/.kube/{project}-{env}-{role}.yaml
```

The files are stored in Google Cloud Secret Manager, so anyone with access to the secret can get started with:

```bash
cork-kube init prod maintainer
```

## Commands

- [kubeconfig generate](#kubeconfig-generate) — Create a role and its kubeconfig
- [kubeconfig list](#kubeconfig-list) — List roles for a project

---

## Configuration

List the roles for each environment in your `.cork-kube-config`:

```json
{
  "environments": {
    "prod": {
      "project": "my-gcp-project",
      "platform": "microk8s",
      "namespace": "my-project-prod",
      "kubeconfig": {
        "roles": {
          "maintainer": { "secret": "kubeconfig-my-project-prod-maintainer" },
          "admin": { "secret": "kubeconfig-my-project-prod-admin" }
        }
      }
    }
  }
}
```

| Property | Description |
|---|---|
| `roles.<role>.secret` | Google Cloud secret holding the kubeconfig. Fetched when the file does not exist locally. |
| `roles.<role>.context` | Optional. Context to use. Defaults to the only context in the file, then the file's current context. |

An environment with an `alias` and no `kubeconfig` of its own uses the roles and files of the aliased environment.

## Which role is used

When a role is given (`cork-kube init <env> <role>`, or `--role <role>` on other commands), that role is used or the command fails.

When no role is given, the first match is used and printed to the screen:

1. The first role **in config order** that has a local file. List your least privileged role first.
2. The first configured role, fetched from Google Cloud.
3. If no roles are configured: `kubeconfig.file`, then the first `~/.kube/{project}-{env}-*.yaml` file by name, then the [single kubeconfig](activate.md#custom-kubeconfig-microk8s) for the environment.

`start`, `stop`, `restart`, `pod`, `secrets deploy` and `dashboard` do not remember the role used with `init`. Use `--role` if you do not want the default.

---

## kubeconfig generate

Create a role in the cluster and generate its kubeconfig. Prompts for anything not provided.

```bash
cork-kube kubeconfig generate <env> [role] [options]
```

You need a kubeconfig with cluster admin access to create a role.

**Options:**

| Flag | Description |
|---|---|
| `-c, --config <config>` | Path to config file |
| `-p, --project <project>` | Project name |
| `--preset <preset>` | Permissions to give the role, see below |
| `--grant <grants>` | Custom permissions, ex: `workloads=write,secrets=none`. Groups not listed are `none`. |
| `--admin-kubeconfig <file>` | Kubeconfig with cluster admin access |
| `--admin-context <context>` | Context to use from the admin kubeconfig |
| `--rotate` | Replace the role's token. Existing kubeconfig files for the role stop working. |
| `--no-upload` | Do not store the kubeconfig in Google Cloud |
| `-d, --dry-run` | Print the RBAC yaml without making any changes |
| `-y, --yes` | Skip confirmations, including the upload. Roles with cluster admin always need to be confirmed. |

**Examples:**

```bash
# Prompt for everything
cork-kube kubeconfig generate prod

# Review what would be created
cork-kube kubeconfig generate prod maintainer --preset maintainer --dry-run

# Custom permissions
cork-kube kubeconfig generate prod ci --grant workloads=write,configmaps=write,networking=read

# Replace a leaked token
cork-kube kubeconfig generate prod maintainer --rotate
```

### Presets

| Preset | Access |
|---|---|
| `maintainer` | Read/write for all groups below |
| `viewer` | Read for all groups below, except secrets |
| `custom` | Choose `none`, `read` or `write` for each group |
| `admin` | Full control of the namespace, plus PersistentVolumes for the whole cluster |
| `cluster-admin` | Full control of the whole cluster, including all other apps |

| Group | Resources |
|---|---|
| `workloads` | Deployments, StatefulSets, DaemonSets, ReplicaSets, Jobs, CronJobs, Pods, HorizontalPodAutoscalers, PodDisruptionBudgets. Read includes logs and events. Write includes exec, port-forward and scale. |
| `configmaps` | ConfigMaps |
| `secrets` | Secrets |
| `networking` | Services, Ingresses |
| `storage` | PersistentVolumeClaims |

`cork-kube start` usually needs write on all five groups.

### RBAC yaml

The permissions for each role are saved next to your `.cork-kube-config`, and should be committed:

```
.cork-kube-config
roles/
  dev/maintainer.yaml
  prod/maintainer.yaml
  prod/admin.yaml
```

The yaml never contains a token. Once the file exists it is the source of truth: to change a role, edit the file and run `generate` again. Passing `--preset` or `--grant` replaces the file, after a confirmation.

Permissions removed from the file are also removed from the cluster. cork-kube finds them by the `cork-kube.library.ucdavis.edu/account` label, so keep that label on any bindings you add by hand.

`start` does not apply these files.

### Rotating a token

After running `generate --rotate`, everyone using the role needs to fetch the new file:

```bash
cork-kube init prod maintainer --refresh
```

### Security notes

- Service accounts and tokens are kept in the `cork-kube-access` namespace. Anyone who can read secrets or create pods in a namespace can act as any service account in it, so keeping them in the app namespace would let a maintainer become an admin.
- Write access to workloads can read any secret in the namespace, by mounting it in a pod. `secrets=none` prevents accidents, not intent.
- Unless the cluster enforces [Pod Security Standards](https://kubernetes.io/docs/concepts/security/pod-security-standards/), write access to workloads or PersistentVolumes can reach the node's filesystem through `hostPath`.
- Anyone who can read all secrets in the Google Cloud project can fetch the `admin` kubeconfig. Restrict access to individual secrets with IAM.
- Tokens do not expire. Use `--rotate` when someone leaves or a file is exposed.

---

## kubeconfig list

List the configured roles, and role files found in `~/.kube`.

```bash
cork-kube kubeconfig list [env] [options]
```

| Flag | Description |
|---|---|
| `-c, --config <config>` | Path to config file |
| `-p, --project <project>` | Project name |
| `-o, --output <format>` | Output format: `json` or `yaml` (default: `yaml`) |
