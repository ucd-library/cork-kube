# cork-kube secrets

The `secrets` command deploys Kubernetes Secrets sourced from [Google Cloud Secret Manager](https://cloud.google.com/secret-manager). This keeps sensitive values — API keys, passwords, certificates — out of your git repository and in a managed, access-controlled secret store.

Secrets are defined in the `secrets` section of your `.cork-kube-config`. See [Project Config — secrets](project-config.md#secrets) for configuration details.

When you run `cork-kube start` without specifying a service or group, it automatically deploys secrets before starting services. Use `cork-kube secrets deploy` directly when you want to update a secret independently of a full deployment.

## secrets deploy

Create or update the secrets for the given environment from Google Cloud Secret Manager.

```bash
cork-kube secrets deploy <env> [options]
```

Secrets are updated in place with `kubectl replace`, they are not deleted first. A replace overwrites the whole secret, so keys removed from the config are removed from the secret too. Running pods are not restarted; pods that read secrets as environment variables keep the old values until they are restarted (see `cork-kube restart`).

Every secret cork-kube writes is labeled `app.kubernetes.io/managed-by=cork-kube`, which [secrets prune](#secrets-prune) uses, and annotated with `cork-kube/deployed-at`, which [secrets list](#secrets-list) shows as `UPDATED`.

If a secret fails to deploy (for example the GCSM secret does not exist), the other secrets are still deployed. The failures are listed at the end and the command exits with code 1, unless `--ignore-secret-errors` is set.

**Arguments:**

| Argument | Description |
|---|---|
| `<env>` | Environment to deploy secrets to |

**Options:**

| Flag | Description |
|---|---|
| `-c, --config <config>` | Path to config file |
| `-p, --project <project>` | Project name |
| `-s, --secret <name>` | Deploy only a specific secret by name |
| `-r, --redeploy` | Delete the existing secret before recreating it. Only needed when the secret type changes, ex: generic to tls, since Kubernetes can not change the type of an existing secret. |
| `--ignore-secret-errors` | Report failures as warnings and exit 0 |
| `--role <role>` | Kubeconfig role to use. Defaults to the first configured role |
| `--use-env-kubeconfig` | Use the `KUBECONFIG` environment variable value for `--kubeconfig` |
| `--context <context>` | Override the kubectl context name |

**Examples:**

```bash
# Create or update all secrets for the staging environment
cork-kube secrets deploy -p my-project staging

# Create or update a single secret
cork-kube secrets deploy -p my-project staging -s my-api-key

# Recreate a secret whose type changed
cork-kube secrets deploy -p my-project staging -s my-app-tls -r
```

## secrets list

List the secrets defined in the config for the environment, and their state in the cluster. Secret values are never read or shown, and Google Cloud Secret Manager is not called.

```bash
cork-kube secrets list <env> [options]
```

```
  NAMESPACE  NAME            SOURCE      TYPE               AGE  UPDATED  STATUS
  proj       my-app-secrets  mappings    Opaque             12d  2h       deployed
  proj       my-app-env      env-file    Opaque             3d   3d       deployed (unmanaged)
  ingress    my-app-tls      tls         kubernetes.io/tls  40d  5d       deployed
  proj       app-kubeconfig  kubeconfig  ConfigMap          1d   1d       deployed
  proj       new-secret      mappings    -                  -    -        missing
```

`AGE` is the time since the secret was first created. `UPDATED` is the time since the last `secrets deploy`, from the `cork-kube/deployed-at` annotation that deploy adds. Kubernetes does not record a last update time itself, so secrets deployed before this annotation was added show the last time their data changed (from `metadata.managedFields`), or their creation time.

| Status | Description |
|---|---|
| `deployed` | The secret exists in the cluster. Kubeconfig entries are config maps. |
| `missing` | The secret is in the config but not in the cluster. Run `secrets deploy`. |
| `(unmanaged)` | The secret does not have the cork-kube label yet. It is added on the next `secrets deploy`. |
| `(type mismatch: expected ...)` | The secret type in the cluster does not match the config. Run `secrets deploy -s <name> -r`. |

With `-v`, each key is listed with the GCSM secret it comes from (or the role, for kubeconfig entries). Keys in the config but not in the cluster are marked `(missing in cluster)`, ex: a mapping was added but the secret was not redeployed. Keys in the cluster but not in the config are marked `(in cluster, not in config)`. Env file keys come from the GCSM contents, so they are listed from the cluster without a check.

```
  proj       my-app-secrets  mappings    Opaque             12d  deployed
      DB_PASSWORD  <- gcsm my-app-db-password
      API_KEY      <- gcsm my-app-api-key  (missing in cluster)
  proj       my-app-env      env-file    Opaque             3d   deployed
      (env file)  <- gcsm my-app-staging-env-file
                  env file keys: FOO, BAR
```

**Options:**

| Flag | Description |
|---|---|
| `-c, --config <config>` | Path to config file |
| `-p, --project <project>` | Project name |
| `-v, --verbose` | Show each key and the GCSM secret it comes from, and keys that differ from the config |
| `--all` | Also show the secrets in the project namespace that are not in the config, and whether [secrets prune](#secrets-prune) would delete them |
| `--role <role>` | Kubeconfig role to use. Defaults to the first configured role |
| `--use-env-kubeconfig` | Use the `KUBECONFIG` environment variable value for `--kubeconfig` |
| `--context <context>` | Override the kubectl context name |

**Examples:**

```bash
# List the secrets for staging
cork-kube secrets list -p my-project staging

# Include key names and every secret in the namespace
cork-kube secrets list -p my-project staging -v --all
```

## secrets prune

Show the secrets in the project namespace that are not defined in the config for the environment, then delete them after confirmation.

```bash
cork-kube secrets prune <env> [options]
```

Only the project namespace is checked. Namespaces set on individual secrets (ex: a TLS secret in `ingress-nginx`) are shared with other projects and are never pruned.

Each secret that is not in the config is listed as `prune` or `protected`. Protected secrets are never deleted. A secret is protected when:

| Reason | Description |
|---|---|
| `type ...` | The type is not `Opaque` or `kubernetes.io/tls`. Covers service account tokens, Helm releases, image pull secrets and bootstrap tokens. |
| `owned by ...` | The secret has an owner reference, so another resource manages it. |
| `cert-manager` | The secret has a `cert-manager.io/*` annotation. |
| `used by ...` | A Deployment, StatefulSet, DaemonSet, Job, CronJob or Pod in the namespace references it through a volume, `env.valueFrom`, `envFrom` or `imagePullSecrets`. |
| `unmanaged` | The secret does not have the `app.kubernetes.io/managed-by=cork-kube` label. Secrets deployed before this label was added get it on their next `secrets deploy`. Use `--include-unmanaged` to lift this rule only. |

**Options:**

| Flag | Description |
|---|---|
| `-c, --config <config>` | Path to config file |
| `-p, --project <project>` | Project name |
| `-y, --yes` | Do not prompt for confirmation |
| `--dry-run` | Only show the secrets, do not delete |
| `--include-unmanaged` | Allow secrets without the cork-kube label to be pruned. All other protections still apply. |
| `--role <role>` | Kubeconfig role to use. Defaults to the first configured role |
| `--use-env-kubeconfig` | Use the `KUBECONFIG` environment variable value for `--kubeconfig` |
| `--context <context>` | Override the kubectl context name |

**Examples:**

```bash
# See what would be pruned
cork-kube secrets prune -p my-project staging --dry-run

# Prune, with a confirmation prompt
cork-kube secrets prune -p my-project staging

# Include secrets created before cork-kube labeled its secrets
cork-kube secrets prune -p my-project staging --include-unmanaged
```
