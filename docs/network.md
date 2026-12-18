# Network

The `network` command writes Kubernetes [NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/) templates into your deployment repository. The templates are deployed like any other service.

## Commands

- [network ns-isolation](#network-ns-isolation): Isolate all services to the project namespace

---

## network ns-isolation

Write a default NetworkPolicy that scopes every pod in the project namespace to that namespace. By default it also adds the template to `.cork-kube-config` as a service, so `cork-kube start <env> --all` deploys it.

```bash
cork-kube network ns-isolation [options]
```

**Options:**

| Flag | Description |
|---|---|
| `-c, --config <config>` | Path to config file |
| `-p, --project <project>` | Project name. Defaults to the `.cork-kube-config` in the current directory |
| `-d, --dir <dir>` | Output directory, relative to the `.cork-kube-config` directory. Default: `networking/default-ns-isolation` |
| `--no-ingress-nginx` | Do not allow ingress from the ingress-nginx namespace |
| `--ingress-nginx-namespace <namespace>` | Name of the ingress-nginx namespace. Default: `ingress-nginx` |
| `--no-monitoring` | Do not allow ingress from the monitoring namespace (Prometheus) |
| `--monitoring-namespace <namespace>` | Name of the monitoring namespace. Default: `monitoring` |
| `--allow-ingress-from <namespaces...>` | More namespaces allowed to send traffic to the project's pods |
| `--no-add-service` | Do not change `.cork-kube-config`. Prints the service entry to add instead |
| `-f, --force` | Overwrite existing files |

**What it writes:**

```
networking/default-ns-isolation/
  kustomization.yaml
  networkpolicy.yaml
```

It also adds this entry to the `services` array in `.cork-kube-config`, if there is no service with that path yet:

```json
{ "path": "./networking/default-ns-isolation", "group": "networking" }
```

The service name is the directory name, `default-ns-isolation`.

**What the policy allows:**

The policy selects every pod in the namespace (`podSelector: {}`) and controls both ingress and egress.

| Direction | Allowed |
|---|---|
| Ingress | Pods in the same namespace |
| Ingress | Pods in the `ingress-nginx` namespace, unless `--no-ingress-nginx` is set |
| Ingress | Pods in the `monitoring` namespace, so Prometheus can scrape pods and services directly, unless `--no-monitoring` is set |
| Ingress | Pods in each `--allow-ingress-from` namespace |
| Egress | Pods in the same namespace |
| Egress | Cluster DNS (`kube-dns` in `kube-system`, port 53) |
| Egress | The public internet: `0.0.0.0/0` except `10.0.0.0/8`, `172.16.0.0/12` and `192.168.0.0/16` |

Everything else is blocked, including traffic to and from pods in other namespaces. Pod and service IPs fall in the private ranges, so the egress rule does not reach other namespaces. The GKE metadata server and NodeLocal DNS use `169.254.x.x` addresses, which are not in those ranges, so they stay reachable.

**Examples:**

```bash
# Write the policy and add it to the project config
cork-kube network ns-isolation -p my-project

# Deploy it
cork-kube start -p my-project staging -s default-ns-isolation

# Also allow traffic from another namespace
cork-kube network ns-isolation -p my-project --allow-ingress-from my-shared-clients -f

# Write the files only, add the service yourself
cork-kube network ns-isolation -p my-project --no-add-service
```

**Caveats:**

- **kubectl access is not affected.** `kubectl exec`, `logs` and `port-forward` go through the API server and kubelet, not the pod network, so the policy does not block them. Access is controlled by the role's RBAC (see [kubeconfig presets](kubeconfig.md#presets)). The API server service/pod proxy (`kubectl get --raw .../proxy`, `kubectl proxy`) does use the pod network and is blocked.
- **The cluster has to enforce NetworkPolicies.** On GKE, that means Dataplane V2 or the network policy add-on. docker-desktop does not enforce NetworkPolicies, so the policy applies there but has no effect.
- **Load balancers.** Services exposed directly through a GKE load balancer, not through ingress-nginx, are blocked. Add your own policy that allows the load balancer ranges.
- **Shared services in other namespaces.** Calls to services in another namespace, such as a shared database, are blocked. Add another NetworkPolicy for that traffic. NetworkPolicies are additive, so another policy can only allow more traffic.
- **Private IPs outside the cluster.** Egress to private addresses outside the cluster, such as a Cloud SQL private IP or a VPN, is blocked too. Allow it with another policy.
