import yaml from 'js-yaml';

const READ = ['get', 'list', 'watch'];
const WRITE = ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete'];

/**
 * @class Rbac
 * @description Builds the Kubernetes RBAC manifests for a project role.  Service accounts
 * are kept outside of the app namespace.  Anyone who can read secrets or create pods in a
 * namespace can act as any service account in that namespace.
 */
class Rbac {

  constructor() {
    this.ACCESS_NAMESPACE = 'cork-kube-access';
    this.ACCOUNT_LABEL = 'cork-kube.library.ucdavis.edu/account';
    this.VOLUME_ROLE = 'cork-kube-volume-admin';
    this.API_GROUP = 'rbac.authorization.k8s.io';
    this.LEVELS = ['none', 'read', 'write'];

    this.GROUPS = {
      workloads : {
        description : 'deployments, stateful sets, daemon sets, jobs, cron jobs, pods',
        resources : {
          '' : ['pods'],
          'apps' : ['deployments', 'statefulsets', 'daemonsets', 'replicasets'],
          'batch' : ['jobs', 'cronjobs'],
          'autoscaling' : ['horizontalpodautoscalers'],
          'policy' : ['poddisruptionbudgets']
        },
        read : [
          {apiGroups: [''], resources: ['pods/log', 'events'], verbs: READ},
          {apiGroups: ['events.k8s.io'], resources: ['events'], verbs: READ},
          {apiGroups: ['metrics.k8s.io'], resources: ['pods'], verbs: ['get', 'list']}
        ],
        write : [
          {apiGroups: [''], resources: ['pods/exec', 'pods/attach', 'pods/portforward'], verbs: ['get', 'create']},
          {apiGroups: ['apps'], resources: ['deployments/scale', 'statefulsets/scale', 'replicasets/scale'], verbs: ['get', 'update', 'patch']}
        ]
      },
      configmaps : {
        description : 'config maps',
        resources : {'' : ['configmaps']}
      },
      secrets : {
        description : 'secrets',
        resources : {'' : ['secrets']}
      },
      networking : {
        description : 'services, ingresses',
        resources : {
          '' : ['services'],
          'networking.k8s.io' : ['ingresses']
        },
        read : [
          {apiGroups: [''], resources: ['endpoints'], verbs: READ},
          {apiGroups: ['discovery.k8s.io'], resources: ['endpointslices'], verbs: READ}
        ]
      },
      storage : {
        description : 'persistent volume claims',
        resources : {'' : ['persistentvolumeclaims']}
      }
    };

    this.PRESETS = {
      maintainer : {
        description : 'read/write workloads, config maps, secrets, networking and storage in the namespace',
        grants : {workloads: 'write', configmaps: 'write', secrets: 'write', networking: 'write', storage: 'write'}
      },
      viewer : {
        description : 'read everything in the namespace except secrets',
        grants : {workloads: 'read', configmaps: 'read', secrets: 'none', networking: 'read', storage: 'read'}
      },
      custom : {
        description : 'choose none, read or write for each group of resources'
      },
      admin : {
        description : 'full control of the namespace, plus persistent volumes for the whole cluster'
      },
      'cluster-admin' : {
        description : 'full control of the whole cluster, including all other apps'
      }
    };
  }

  /**
   * @method getAccountName
   * @description Get the service account name for a role
   *
   * @param {Object} opts
   * @param {String} opts.project project name
   * @param {String} opts.env environment name
   * @param {String} opts.role role name
   * @returns {String}
   */
  getAccountName(opts={}) {
    return `${opts.project}-${opts.env}-${opts.role}`
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-');
  }

  /**
   * @method parseGrants
   * @description Parse a grant string, ex: workloads=write,secrets=none.  Groups that
   * are not listed are set to none.  Throws an error if invalid.
   *
   * @param {String} str grant string
   * @returns {Object} map of group name to level
   */
  parseGrants(str) {
    let grants = {};
    for( let group in this.GROUPS ) grants[group] = 'none';

    for( let item of str.split(',') ) {
      let [group, level] = item.split('=').map(v => v.trim());
      if( !Object.hasOwn(this.GROUPS, group) ) {
        throw new Error(`Unknown grant: ${group}. Options: ${Object.keys(this.GROUPS).join(', ')}`);
      }
      if( !this.LEVELS.includes(level) ) {
        throw new Error(`Unknown level for ${group}: ${level}. Options: ${this.LEVELS.join(', ')}`);
      }
      grants[group] = level;
    }
    return grants;
  }

  /**
   * @method getRules
   * @description Get the RBAC rules for a set of grants
   *
   * @param {Object} grants map of group name to level
   * @returns {Array<Object>} RBAC rules
   */
  getRules(grants) {
    let rules = [];
    for( let name in this.GROUPS ) {
      let level = grants[name] || 'none';
      if( level === 'none' ) continue;

      let group = this.GROUPS[name];
      for( let apiGroup in group.resources ) {
        rules.push({
          apiGroups : [apiGroup],
          resources : group.resources[apiGroup],
          verbs : level === 'write' ? WRITE : READ
        });
      }
      rules.push(...(group.read || []));
      if( level === 'write' ) rules.push(...(group.write || []));
    }
    return rules;
  }

  /**
   * @method build
   * @description Build the manifests for a role.  The token secret does not have a token,
   * Kubernetes adds it to the secret in the cluster.
   *
   * @param {Object} opts
   * @param {String} opts.account service account name
   * @param {String} opts.namespace app namespace
   * @param {String} opts.preset preset name
   * @param {Object} opts.grants map of group name to level.  Not used for admin presets
   * @returns {Array<Object>} manifests
   */
  build(opts={}) {
    let {account, namespace, preset} = opts;
    let labels = {[this.ACCOUNT_LABEL]: account};

    let binding = (kind, name, roleKind, roleName) => ({
      apiVersion : this.API_GROUP+'/v1',
      kind,
      metadata : kind === 'RoleBinding' ? {name, namespace, labels} : {name, labels},
      subjects : [{kind: 'ServiceAccount', name: account, namespace: this.ACCESS_NAMESPACE}],
      roleRef : {apiGroup: this.API_GROUP, kind: roleKind, name: roleName}
    });

    let manifests = [
      {
        apiVersion : 'v1',
        kind : 'ServiceAccount',
        metadata : {name: account, namespace: this.ACCESS_NAMESPACE, labels}
      },
      {
        apiVersion : 'v1',
        kind : 'Secret',
        metadata : {
          name : this.getTokenName(account),
          namespace : this.ACCESS_NAMESPACE,
          labels,
          annotations : {'kubernetes.io/service-account.name': account}
        },
        type : 'kubernetes.io/service-account-token'
      }
    ];

    // a bindings roleRef can not be changed, so each type of binding has its own name
    if( preset === 'cluster-admin' ) {
      manifests.push(binding('ClusterRoleBinding', account+'-cluster-admin', 'ClusterRole', 'cluster-admin'));
    } else if( preset === 'admin' ) {
      manifests.push(
        binding('RoleBinding', account+'-admin', 'ClusterRole', 'admin'),
        {
          apiVersion : this.API_GROUP+'/v1',
          kind : 'ClusterRole',
          metadata : {name: this.VOLUME_ROLE},
          rules : [
            {apiGroups: [''], resources: ['persistentvolumes'], verbs: WRITE},
            {apiGroups: ['storage.k8s.io'], resources: ['storageclasses'], verbs: READ}
          ]
        },
        binding('ClusterRoleBinding', account+'-volumes', 'ClusterRole', this.VOLUME_ROLE)
      );
    } else {
      manifests.push(
        {
          apiVersion : this.API_GROUP+'/v1',
          kind : 'Role',
          metadata : {name: account, namespace, labels},
          rules : this.getRules(opts.grants)
        },
        binding('RoleBinding', account, 'Role', account)
      );
    }

    return manifests;
  }

  /**
   * @method getTokenName
   * @description Get the name of the secret holding the service account token
   *
   * @param {String} account service account name
   * @returns {String}
   */
  getTokenName(account) {
    return account+'-token';
  }

  /**
   * @method getError
   * @description Check that manifests, which may have been edited by hand, still define the
   * service account and token for a role.
   *
   * @param {Array<Object>} manifests
   * @param {String} account service account name
   * @returns {String|null} error message or null if valid
   */
  getError(manifests, account) {
    let has = (kind, name) => manifests.find(m =>
      m.kind === kind && m.metadata?.name === name && m.metadata?.namespace === this.ACCESS_NAMESPACE
    );
    if( !has('ServiceAccount', account) ) {
      return `ServiceAccount ${this.ACCESS_NAMESPACE}/${account} not found`;
    }
    let token = has('Secret', this.getTokenName(account));
    if( !token ) {
      return `Secret ${this.ACCESS_NAMESPACE}/${this.getTokenName(account)} not found`;
    }
    if( token.data || token.stringData ) {
      return `Secret ${this.getTokenName(account)} contains data. Tokens should never be stored in this file`;
    }
    return null;
  }

  /**
   * @method isClusterAdmin
   * @description Check if manifests give full control of the cluster; by binding to
   * cluster-admin or with a cluster wide wildcard rule.
   *
   * @param {Array<Object>} manifests
   * @returns {Boolean}
   */
  isClusterAdmin(manifests) {
    return manifests.some(m =>
      (m.kind === 'ClusterRoleBinding' && m.roleRef?.name === 'cluster-admin') ||
      (m.kind === 'ClusterRole' && (m.rules || []).some(r =>
        r.resources?.includes('*') && r.verbs?.includes('*')
      ))
    );
  }

  /**
   * @method describe
   * @description Get a readable summary of the access given by manifests
   *
   * @param {Array<Object>} manifests
   * @returns {Array<String>} lines of text
   */
  describe(manifests) {
    let lines = [];
    for( let m of manifests ) {
      if( m.kind === 'RoleBinding' && m.roleRef?.kind === 'ClusterRole' ) {
        lines.push(`namespace ${m.metadata.namespace}: built-in role ${m.roleRef.name}`);
      } else if( m.kind === 'ClusterRoleBinding' ) {
        lines.push(`whole cluster: role ${m.roleRef?.name}`);
      } else if( m.kind === 'Role' || m.kind === 'ClusterRole' ) {
        let scope = m.kind === 'Role' ? `namespace ${m.metadata.namespace}` : 'whole cluster';
        for( let rule of (m.rules || []) ) {
          lines.push(`${scope}: ${(rule.resources || []).join(', ')} (${(rule.verbs || []).join(', ')})`);
        }
      }
    }
    return lines;
  }

  /**
   * @method stringify
   * @description Convert manifests to a multi document yaml string
   *
   * @param {Array<Object>} manifests
   * @returns {String}
   */
  stringify(manifests) {
    return manifests.map(m => yaml.dump(m, {noRefs: true})).join('---\n');
  }

  /**
   * @method parse
   * @description Parse a multi document yaml string
   *
   * @param {String} str
   * @returns {Array<Object>} manifests
   */
  parse(str) {
    return yaml.loadAll(str).filter(m => m);
  }

}

const inst = new Rbac();
export default inst;
