import path from 'path';
import config from './config.js';
import apply from './apply.js';
import fs from 'fs';
import kubectl from './kubectl.js';
import kubeconfigs from './kubeconfig.js';
import gcloud from './gcloud.js';
import colors from 'colors';
import yaml from 'js-yaml';
import os from 'os';
import templateConfig from './template-config.js';
import prompt from './prompt.js';

class Deploy {

  constructor() {
    this.NO_REMOVE_KINDS = ['PersistentVolumeClaim', 'PersistentVolume', 'Service'];
  }

  async all(opts={}) {
    let c = config.data.local;
    if( !c ) {
      console.error(`Config file does not exist: ${config.localFile}`);
      process.exit(1);
    }

    for( let service of c.services ) {
      await this.service(service.name, opts);
    }
  }

  async service(serviceName, opts={}) {
    if( typeof opts !== 'object' ) {
      opts = {debug: opts};
    }

    let corkKubeConfig = config.corkKubeConfig;
    let c = await this.renderTemplate(serviceName, opts);
    if( c.ignore ) {
      console.log(`Skipping service ${c.name}, ignore flag set\n`);
      return;
    }

    if( opts.debug ) {
      console.log(`--- Cork Kube Service Config ---`);
      console.log(JSON.stringify(c, null, 2));
      console.log(`\n--- Kubernetes Config ---`);
      c.dryRun = true;
      c.quiet = true;
    }

    await apply(c.path, c, corkKubeConfig);
  }

  /**
   * @method getCurrentSecrets
   * @description Get the secrets in a list of namespaces.  Only the required namespaces
   * are read, roles scoped to a namespace can not list secrets for the whole cluster.
   *
   * @param {Array<String>} namespaces
   * @returns {Promise<Array<Object>>} list of {namespace, name}
   */
  async getCurrentSecrets(namespaces) {
    let secrets = [];
    for( let namespace of new Set(namespaces) ) {
      try {
        secrets.push(...await kubectl.getSecrets({namespace}));
      } catch(e) {
        console.error(`Unable to list secrets in namespace ${namespace}:\n${e.stderr || e.message}`);
        process.exit(1);
      }
    }
    return secrets;
  }

  /**
   * @method removeSecret
   * @description Delete a secret if it exists.  Only used by --redeploy and prune.
   *
   * @param {Object|String} secret secret name or {name, namespace}
   * @param {Array<Object>} [currentSecrets] secrets in the cluster, list of {namespace, name}.
   * Fetched if not provided.
   * @returns {Promise<Boolean>} true if the secret was deleted
   */
  async removeSecret(secret, currentSecrets) {
    if( typeof secret === 'string' ) {
      secret = {
        name: secret,
        namespace: kubectl.runtimeParams?.namespace || 'default',
      }
    }

    if( !currentSecrets ) {
      currentSecrets = await this.getCurrentSecrets([secret.namespace]);
    }

    if( currentSecrets.find(s => s.name === secret.name && s.namespace === secret.namespace) ) {
      console.log(colors.yellow(`Removing secret ${secret.namespace}.${secret.name}`));
      await kubectl.delete('secret', secret.name, {namespace: secret.namespace});
      return true;
    }

    console.log(colors.yellow(`Secret ${secret.namespace}.${secret.name} not found, skipping removal`));
    return false;
  }

  /**
   * @method getEnvSecrets
   * @description Get the secret definitions for the current environment.  Falls back
   * to the environment alias if the environment has no secrets defined.  Exits if
   * no secrets are found.
   *
   * @returns {Object} {env, secrets} where env is the environment (or alias) name
   * the secrets were found under
   */
  getEnvSecrets() {
    let c = config.data.local;
    let corkKubeConfig = config.corkKubeConfig;

    let env = corkKubeConfig?.env;
    let secrets = c?.secrets?.[env];
    if( !secrets ) {
      if( corkKubeConfig.alias && c?.secrets?.[corkKubeConfig.alias] ) {
        console.log(`Using alias ${corkKubeConfig.alias} for environment secrets`);
        env = corkKubeConfig.alias;
        secrets = c.secrets[env];
      } else {
        console.error(`Secrets not found for environment ${corkKubeConfig.env}`);
        process.exit(1);
      }
    }

    return {env, secrets};
  }

  /**
   * @method getSecretNamespace
   * @description Get the namespace a secret definition deploys to
   *
   * @param {Object} secret secret definition from the project config
   * @returns {String}
   */
  getSecretNamespace(secret) {
    return secret.namespace || kubectl.runtimeParams?.namespace || 'default';
  }

  /**
   * @method secrets
   * @description Create or update the secrets for the current environment.  Secrets
   * are never deleted unless opts.redeploy is set.  A failed secret does not stop the
   * others from deploying; failures are listed at the end and the process exits with
   * code 1, unless opts.ignoreSecretErrors is set.
   *
   * @param {Object} [opts={}]
   * @param {String} [opts.secret] only deploy the secret with this k8sName
   * @param {Boolean} [opts.redeploy] delete each secret before creating it
   * @param {Boolean} [opts.ignoreSecretErrors] report failures as warnings and do not exit
   * @returns {Promise<Array<Object>>} list of failures {name, error}
   */
  async secrets(opts={}) {
    let {env, secrets} = this.getEnvSecrets();

    if( opts.secret ) {
      let secret = secrets.find(s => s.k8sName === opts.secret);
      if( !secret ) {
        console.error(`Secret ${opts.secret} not found in env ${env} in config: ${config.localFile}`);
        process.exit(1);
      }
      secrets = [secret];
    }

    // kubeconfig entries are configmaps, they are not listed with the secrets
    let namespaces = secrets.filter(s => !s.kubeconfig).map(s => this.getSecretNamespace(s));
    let currentSecrets = await this.getCurrentSecrets(namespaces);

    let failures = [];
    for( let secret of secrets ) {
      let namespace = this.getSecretNamespace(secret);
      let exists = currentSecrets.some(s => s.name === secret.k8sName && s.namespace === namespace);

      try {
        if( opts.redeploy && exists && !secret.kubeconfig ) {
          await this.removeSecret({name: secret.k8sName, namespace}, currentSecrets);
          exists = false;
        }
        await this.secret(secret.k8sName, env, {exists, namespace});
      } catch(e) {
        let error = (e.stderr || e.message || '').trim();
        if( error.includes('field is immutable') ) {
          error += `\nThe secret type changed. Rerun with --redeploy to delete and recreate it.`;
        }
        console.error(colors.red(`Failed to deploy secret ${namespace}.${secret.k8sName}:\n${error}`));
        failures.push({name: `${namespace}.${secret.k8sName}`, error});
      }
    }

    if( failures.length ) {
      let color = opts.ignoreSecretErrors ? colors.yellow : colors.red;
      console.error(color(`\n${failures.length} secret(s) failed to deploy: ${failures.map(f => f.name).join(', ')}`));
      if( !opts.ignoreSecretErrors ) {
        process.exit(1);
      }
    }

    return failures;
  }

  /**
   * @method secret
   * @description Create or update a single secret from Google Cloud Secret Manager.
   * Throws on failure.
   *
   * @param {String} secretName k8sName of the secret
   * @param {String} env environment (or alias) the secret is defined under
   * @param {Object} [opts={}]
   * @param {Boolean} [opts.exists] true if the secret already exists and should be replaced
   * @param {String} [opts.namespace] namespace for the secret
   * @returns {Promise<void>}
   */
  async secret(secretName, env, opts={}) {
    let corkKubeConfig = config.corkKubeConfig;
    let c = config.data.local;

    let secrets = c?.secrets?.[env];
    if( !secrets ) {
      throw new Error(`Secrets not found for environment ${env}`);
    }

    let secret = secrets.find(s => s.k8sName == secretName);
    if( !secret ) {
      throw new Error(`Secret ${secretName} not found in env ${env} in config: ${config.localFile}`);
    }

    if( secret.kubeconfig ) {
      await this.kubeconfig(env, secret);
      return;
    }

    let createOpts = {
      exists : opts.exists,
      namespace : opts.namespace || this.getSecretNamespace(secret)
    };

    console.log(`${opts.exists ? 'Updating' : 'Creating'} secret ${createOpts.namespace}.${colors.green(secret.k8sName)}`);

    if( secret.fromEnvFile === true ) {
      console.log(` - Adding env file secret ${colors.green(secret.k8sName)} from gcsm secret ${colors.green(secret.gcsmName)}`);
      let contents = await gcloud.getSecret(secret.gcsmName, corkKubeConfig);
      await kubectl.createEnvFileSecret(secret.k8sName, contents, createOpts);
      return;
    } else if( secret.tls ) {
      console.log(` - Adding tls secret ${colors.green(secret.k8sName)} from gcsm secrets cert=${colors.green(secret.certGcsmName)} and key=${colors.green(secret.keyGcsmName)}`);
      let cert = await gcloud.getSecret(secret.certGcsmName, corkKubeConfig);
      let key = await gcloud.getSecret(secret.keyGcsmName, corkKubeConfig);
      await kubectl.createTlsSecret(secret.k8sName, key, cert, createOpts);
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-kube-'));
    try {
      let cliFlags = [];
      for( let mapping of secret.mappings || [] ) {
        let contents = await gcloud.getSecret(mapping.gcsmName, corkKubeConfig);
        let file = path.join(tmpDir, mapping.k8sProperty || mapping.gcsmName);
        fs.writeFileSync(file, contents);

        console.log(` - Adding ${colors.green(mapping.k8sProperty || '')} from gcsm secret ${colors.green(mapping.gcsmName)}`);
        cliFlags.push({
          property : mapping.k8sProperty,
          file : file,
          fromEnvFile : mapping.fromEnvFile
        });
      }

      await kubectl.createSecret(secret.k8sName, cliFlags, createOpts);
    } finally {
      fs.rmSync(tmpDir, {recursive: true});
    }
  }

  /**
   * @method getPruneCandidates
   * @description Find the secrets in the project namespace that are not defined in the
   * project config for the current environment.  Each one is marked as prunable or
   * protected.  Protected secrets are never deleted.
   *
   * @param {Object} [opts={}]
   * @param {Boolean} [opts.includeUnmanaged] allow secrets without the cork-kube managed-by
   * label to be pruned.  All other protections still apply.
   * @returns {Promise<Object>} {namespace, candidates} where candidates is a list of
   * {name, type, created, updated, protected, reasons}
   */
  async getPruneCandidates(opts={}) {
    let {secrets} = this.getEnvSecrets();
    let namespace = kubectl.runtimeParams?.namespace || 'default';

    let configured = new Set(
      secrets
        .filter(s => !s.kubeconfig && this.getSecretNamespace(s) === namespace)
        .map(s => s.k8sName)
    );

    let current, workloads;
    try {
      current = await kubectl.getSecretsDetail({namespace});
      workloads = await kubectl.getWorkloads({namespace});
    } catch(e) {
      console.error(`Unable to read secrets and workloads in namespace ${namespace}:\n${e.stderr || e.message}`);
      process.exit(1);
    }

    let referenced = this.getReferencedSecrets(workloads);

    let candidates = [];
    for( let secret of current ) {
      let name = secret.metadata.name;
      if( configured.has(name) ) continue;

      let reasons = [];
      if( !['Opaque', 'kubernetes.io/tls'].includes(secret.type) ) {
        reasons.push(`type ${secret.type}`);
      }
      if( secret.metadata.ownerReferences?.length ) {
        reasons.push('owned by '+secret.metadata.ownerReferences.map(o => `${o.kind}/${o.name}`).join(', '));
      }
      if( Object.keys(secret.metadata.annotations || {}).some(a => a.startsWith('cert-manager.io/')) ) {
        reasons.push('cert-manager');
      }
      if( referenced.has(name) ) {
        reasons.push('used by '+[...referenced.get(name)].join(', '));
      }
      if( !opts.includeUnmanaged && secret.metadata.labels?.[kubectl.MANAGED_BY_LABEL] !== kubectl.MANAGED_BY_VALUE ) {
        reasons.push('unmanaged');
      }

      candidates.push({
        name,
        type : secret.type,
        created : secret.metadata.creationTimestamp,
        updated : secret.updated,
        protected : reasons.length > 0,
        reasons
      });
    }

    return {namespace, candidates};
  }

  /**
   * @method getReferencedSecrets
   * @description Find the secrets referenced by workloads through volumes (including
   * projected volumes), env valueFrom, envFrom and imagePullSecrets
   *
   * @param {Array<Object>} workloads kubernetes workload objects
   * @returns {Map<String, Set<String>>} secret name to set of workload names, ex: Deployment/api
   */
  getReferencedSecrets(workloads) {
    let refs = new Map();
    let add = (name, workload) => {
      if( !name ) return;
      if( !refs.has(name) ) refs.set(name, new Set());
      refs.get(name).add(`${workload.kind}/${workload.metadata.name}`);
    };

    for( let workload of workloads ) {
      let spec = workload.spec?.jobTemplate?.spec?.template?.spec ||
        workload.spec?.template?.spec ||
        workload.spec;
      if( !spec ) continue;

      for( let ps of spec.imagePullSecrets || [] ) add(ps.name, workload);

      for( let volume of spec.volumes || [] ) {
        add(volume.secret?.secretName, workload);
        for( let source of volume.projected?.sources || [] ) {
          add(source.secret?.name, workload);
        }
      }

      let containers = [
        ...(spec.containers || []),
        ...(spec.initContainers || []),
        ...(spec.ephemeralContainers || [])
      ];
      for( let container of containers ) {
        for( let env of container.env || [] ) {
          add(env.valueFrom?.secretKeyRef?.name, workload);
        }
        for( let envFrom of container.envFrom || [] ) {
          add(envFrom.secretRef?.name, workload);
        }
      }
    }

    return refs;
  }

  /**
   * @method prune
   * @description Show the secrets in the project namespace that are not in the project
   * config, then delete the ones that are not protected after confirmation.
   *
   * @param {Object} [opts={}]
   * @param {Boolean} [opts.yes] do not prompt for confirmation
   * @param {Boolean} [opts.dryRun] only show the secrets, do not delete
   * @param {Boolean} [opts.includeUnmanaged] allow secrets without the cork-kube managed-by
   * label to be pruned
   * @returns {Promise<void>}
   */
  async prune(opts={}) {
    let {namespace, candidates} = await this.getPruneCandidates(opts);

    if( !candidates.length ) {
      console.log(`No secrets in namespace ${namespace} outside of the project config`);
      return;
    }

    console.log(`Secrets in namespace ${colors.green(namespace)} not defined in the project config:\n`);
    this.printTable(['NAME', 'TYPE', 'AGE', 'UPDATED', 'STATUS'], candidates.map(c => ({
      cells : [
        c.name,
        c.type,
        this.formatAge(c.created),
        this.formatAge(c.updated),
        c.protected ?
          {text: `protected (${c.reasons.join('; ')})`, color: colors.yellow} :
          {text: 'prune', color: colors.red}
      ]
    })));
    console.log('');

    let prunable = candidates.filter(c => !c.protected);
    if( !prunable.length ) {
      console.log('No secrets to prune');
      return;
    }
    if( opts.dryRun ) {
      console.log(`Dry run, ${prunable.length} secret(s) would be deleted`);
      return;
    }

    if( !opts.yes ) {
      let confirmed = await prompt.confirm(`Delete ${prunable.length} secret(s) from namespace ${namespace}?`);
      prompt.close();
      if( !confirmed ) {
        console.log('Aborted');
        return;
      }
    }

    for( let c of prunable ) {
      console.log(colors.yellow(`Removing secret ${namespace}.${c.name}`));
      await kubectl.delete('secret', c.name, {namespace});
    }
  }

  /**
   * @method getSecretSource
   * @description Get the config type of a secret definition
   *
   * @param {Object} secret secret definition from the project config
   * @returns {String} kubeconfig, tls, env-file or mappings
   */
  getSecretSource(secret) {
    if( secret.kubeconfig ) return 'kubeconfig';
    if( secret.tls ) return 'tls';
    if( secret.fromEnvFile === true ) return 'env-file';
    return 'mappings';
  }

  /**
   * @method getExpectedKeys
   * @description Get the keys a deployed secret should have, based on its definition
   *
   * @param {Object} secret secret definition from the project config
   * @returns {Array<String>|null} key names, or null when the keys depend on the
   * GCSM contents (env files)
   */
  getExpectedKeys(secret) {
    let source = this.getSecretSource(secret);
    if( source === 'kubeconfig' ) return ['kubeconfig'];
    if( source === 'tls' ) return ['tls.crt', 'tls.key'];
    if( source === 'env-file' ) return null;

    let mappings = secret.mappings || [];
    if( mappings.some(m => m.fromEnvFile) ) return null;
    return mappings.map(m => m.k8sProperty || m.gcsmName);
  }

  /**
   * @method getKeySources
   * @description Get where each key of a secret comes from
   *
   * @param {Object} secret secret definition from the project config
   * @returns {Array<Object>} list of {key, from}.  key is null when the keys come from
   * the contents of an env file.  from is a description, ex: gcsm my-secret
   */
  getKeySources(secret) {
    let source = this.getSecretSource(secret);
    if( source === 'kubeconfig' ) return [{key: 'kubeconfig', from: `role ${secret.kubeconfig}`}];
    if( source === 'tls' ) {
      return [
        {key: 'tls.crt', from: `gcsm ${secret.certGcsmName || '(not set)'}`},
        {key: 'tls.key', from: `gcsm ${secret.keyGcsmName || '(not set)'}`}
      ];
    }
    if( source === 'env-file' ) return [{key: null, from: `gcsm ${secret.gcsmName || '(not set)'}`}];

    return (secret.mappings || []).map(m => ({
      key : m.fromEnvFile ? null : (m.k8sProperty || m.gcsmName),
      from : `gcsm ${m.gcsmName}`
    }));
  }

  /**
   * @method formatKeyDetails
   * @description Format the verbose lines for a secrets list row: each key and where it
   * comes from, keys missing from the cluster, and cluster keys not in the config
   *
   * @param {Object} row row from getSecretsStatus
   * @returns {Array<String>} lines to print
   */
  formatKeyDetails(row) {
    let sources = row.sources || [];
    let extraKeys = row.extraKeys || [];
    let width = Math.max(0, ...sources.map(s => (s.key || '(env file)').length), ...extraKeys.map(k => k.length));

    let lines = [];
    for( let s of sources ) {
      let line = `${(s.key || '(env file)').padEnd(width)}  <- ${s.from}`;
      if( s.key && row.missingKeys?.includes(s.key) ) {
        line = colors.yellow(line+'  (missing in cluster)');
      }
      lines.push(line);
    }

    // env file keys are only known from the cluster
    if( row.deployed && sources.some(s => !s.key) ) {
      let known = sources.filter(s => s.key).map(s => s.key);
      let envKeys = row.keys.filter(k => !known.includes(k));
      lines.push(`${''.padEnd(width)}  env file keys: ${envKeys.join(', ') || '(none)'}`);
    }

    for( let key of extraKeys ) {
      lines.push(colors.yellow(`${key.padEnd(width)}  (in cluster, not in config)`));
    }
    return lines;
  }

  /**
   * @method getSecretsStatus
   * @description Get the cluster state of each secret defined for the current environment.
   * Secret values are never read.
   *
   * @returns {Promise<Object>} {env, rows} where rows is a list of {namespace, name, source,
   * deployed, type, created, updated, managed, keys, expectedKeys, missingKeys, extraKeys, typeMismatch}
   */
  async getSecretsStatus() {
    let {env, secrets} = this.getEnvSecrets();
    let projectNamespace = kubectl.runtimeParams?.namespace || 'default';

    let current = {};
    let configMaps = [];
    try {
      let namespaces = new Set(secrets.filter(s => !s.kubeconfig).map(s => this.getSecretNamespace(s)));
      for( let namespace of namespaces ) {
        current[namespace] = await kubectl.getSecretsDetail({namespace});
      }
      if( secrets.some(s => s.kubeconfig) ) {
        configMaps = await kubectl.getConfigMapsDetail({namespace: projectNamespace});
      }
    } catch(e) {
      console.error(`Unable to list secrets:\n${e.stderr || e.message}`);
      process.exit(1);
    }

    let rows = secrets.map(secret => {
      let source = this.getSecretSource(secret);
      let row = {
        namespace : secret.kubeconfig ? projectNamespace : this.getSecretNamespace(secret),
        name : secret.k8sName,
        source,
        deployed : false,
        expectedKeys : this.getExpectedKeys(secret),
        sources : this.getKeySources(secret)
      };

      if( source === 'kubeconfig' ) {
        let cm = configMaps.find(c => c.name === secret.k8sName);
        if( cm ) {
          Object.assign(row, {deployed: true, type: 'ConfigMap', created: cm.created, updated: cm.updated, managed: true, keys: cm.keys});
        }
      } else {
        let s = (current[row.namespace] || []).find(s => s.metadata.name === secret.k8sName);
        if( s ) {
          let expectedType = source === 'tls' ? 'kubernetes.io/tls' : 'Opaque';
          Object.assign(row, {
            deployed : true,
            type : s.type,
            created : s.metadata.creationTimestamp,
            updated : s.updated,
            managed : s.metadata.labels?.[kubectl.MANAGED_BY_LABEL] === kubectl.MANAGED_BY_VALUE,
            keys : s.keys || [],
            typeMismatch : s.type !== expectedType ? expectedType : null
          });
        }
      }

      if( row.deployed && row.expectedKeys ) {
        row.missingKeys = row.expectedKeys.filter(k => !row.keys.includes(k));
        row.extraKeys = row.keys.filter(k => !row.expectedKeys.includes(k));
      }
      return row;
    });

    return {env, rows};
  }

  /**
   * @method listSecrets
   * @description Print the secrets defined for the current environment and their state
   * in the cluster.  Secret values are never printed.
   *
   * @param {Object} [opts={}]
   * @param {Boolean} [opts.verbose] show key names and key drift from the config
   * @param {Boolean} [opts.all] also show secrets in the project namespace that are
   * not in the config
   * @returns {Promise<void>}
   */
  async listSecrets(opts={}) {
    let {env, rows} = await this.getSecretsStatus();

    let tableRows = rows.map(row => {
      let status;
      if( !row.deployed ) {
        status = {text: 'missing', color: colors.red};
      } else {
        let notes = [];
        if( row.managed === false ) notes.push('unmanaged');
        if( row.typeMismatch ) notes.push(`type mismatch: expected ${row.typeMismatch}`);
        status = {
          text : 'deployed' + (notes.length ? ` (${notes.join('; ')})` : ''),
          color : row.typeMismatch ? colors.red : (notes.length ? colors.yellow : colors.green)
        };
      }

      let details = opts.verbose ? this.formatKeyDetails(row) : [];

      return {
        cells : [row.namespace, row.name, row.source, row.type || '-', this.formatAge(row.created) || '-', this.formatAge(row.updated) || '-', status],
        details
      };
    });

    if( opts.all ) {
      let {namespace, candidates} = await this.getPruneCandidates();
      for( let c of candidates ) {
        tableRows.push({
          cells : [
            namespace, c.name, '-', c.type, this.formatAge(c.created) || '-', this.formatAge(c.updated) || '-',
            c.protected ?
              {text: `not in config (protected: ${c.reasons.join('; ')})`, color: colors.gray} :
              {text: 'not in config (prunable)', color: colors.yellow}
          ],
          details : []
        });
      }
    }

    if( !tableRows.length ) {
      console.log(`No secrets defined for environment ${env}`);
      return;
    }

    this.printTable(['NAMESPACE', 'NAME', 'SOURCE', 'TYPE', 'AGE', 'UPDATED', 'STATUS'], tableRows);
  }

  /**
   * @method printTable
   * @description Print rows as aligned columns.  The last column is not padded.
   *
   * @param {Array<String>} headers column headers
   * @param {Array<Object>} rows list of {cells, details}.  A cell is a string or
   * {text, color} where color is a colors function.  details are extra lines printed
   * indented under the row.
   * @returns {void}
   */
  printTable(headers, rows) {
    let text = cell => typeof cell === 'object' ? cell.text : String(cell ?? '');
    let widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => text(r.cells[i]).length)));
    let format = cells => cells.map((cell, i) => {
      let str = i === cells.length-1 ? text(cell) : text(cell).padEnd(widths[i]);
      return typeof cell === 'object' && cell.color ? cell.color(str) : str;
    }).join('  ');

    console.log('  '+format(headers));
    for( let row of rows ) {
      console.log('  '+format(row.cells));
      for( let detail of row.details || [] ) {
        console.log('      '+detail);
      }
    }
  }

  /**
   * @method formatAge
   * @description Format a timestamp as a short age, ex: 5m, 3h, 12d
   *
   * @param {String} timestamp ISO timestamp
   * @returns {String}
   */
  formatAge(timestamp) {
    if( !timestamp ) return '';
    let seconds = Math.floor((Date.now() - new Date(timestamp).getTime()) / 1000);
    if( seconds < 60 ) return seconds+'s';
    if( seconds < 3600 ) return Math.floor(seconds/60)+'m';
    if( seconds < 86400 ) return Math.floor(seconds/3600)+'h';
    return Math.floor(seconds/86400)+'d';
  }

  async remove(serviceName) {
    let c = await this.renderTemplate(serviceName);
    let corkKubeConfig = config.corkKubeConfig;

    if( c.ignore ) {
      console.log(`Skipping removal of ${c.name}, ignore flag set\n`);
      return;
    }

    let {templates} = await kubectl.renderKustomizeTemplates(c.path, c.overlay);
    for( let template of templates ) {
      if( this.NO_REMOVE_KINDS.includes(template.kind) ) {
        console.log(`Skipping removal of ${template.kind} ${template.metadata.name}`);
        continue;
      }
      console.log(`Removing ${template.kind} ${template.metadata.name}`);

      let {stdout, stderr} = await kubectl.delete(template.kind.toLowerCase(), template.metadata.name, corkKubeConfig);
      if( stdout ) console.log(stdout.trim());
      if( stderr ) console.error(stderr);
    }
  }

  async restart(serviceName) {
    let c = await this.renderTemplate(serviceName);
    let corkKubeConfig = config.corkKubeConfig;

    if( c.ignore ) {
      console.log(`Skipping restart of ${c.name}, ignore flag set\n`);
    }

    let {templates} = await kubectl.renderKustomizeTemplates(c.path, c.overlay);
    for( let template of templates ) {
      if( !['StatefulSet', 'Deployment', 'DaemonSet'].includes(template.kind) ) {
        console.log(`Skipping restart of ${template.kind}/${template.metadata.name}\n`);
        continue;
      }

      let {stdout, stderr} = await kubectl.restart(template.kind.toLowerCase(), template.metadata.name, corkKubeConfig);
      if( stdout ) console.log(stdout.trim());
      if( stderr ) console.error(stderr);
    }
  }

  async renderTemplate(serviceName, opts={}) {
    let c = config.data.local;
    
    if( !c ) {
      console.error(`Config file does not exist: ${config.localFile}`);
      process.exit(1);
    }

    let service = c.services.find(s => s.name == serviceName);
    if( !service ) {
      console.error(`Service ${serviceName} not found in config: ${config.localFile}`);
      process.exit(1);
    }

    let env = config.corkKubeConfig?.env;
    let alias = config.corkKubeConfig?.alias;

    let envConfig = service?.environments?.[env];
    if( !envConfig && alias && service?.environments?.[alias] ) {
      if( !opts.quiet ) {
        console.log(`Using alias ${colors.yellow(alias)} for service ${colors.yellow(serviceName)} environment, ${colors.yellow(env)} not found`);
      }
      envConfig = service?.environments?.[alias];
    }
    if( !envConfig ) envConfig = {};

    if( !envConfig.overlay ) {
      if( alias ) {
        if( !opts.quiet ) {
          console.log(`No overlay specified in ${colors.yellow(env)} found for service ${colors.yellow(serviceName)}. Using ${colors.yellow(`overlay=${env},${alias}`)}`);
        }
        envConfig.overlay = [env, alias];
      } else {
        if( !opts.quiet ) {
          console.log(`No overlay specified in ${colors.yellow(env)} found for service ${colors.yellow(serviceName)}. Using ${colors.yellow(`overlay=${env}`)}`);
        }
        envConfig.overlay = env;
      }
    }

    let serviceTemplates = [];
    this._asArray(service.template).forEach(t => serviceTemplates.push(this.getServiceTemplate(c, t)));
    this._asArray(envConfig.template).forEach(t => serviceTemplates.push(this.getServiceTemplate(c, t)));

    c = this._merge(service, envConfig, ...serviceTemplates);

    if( !c.path ) {
      console.error(`No path defined for service ${service}`);
      process.exit(1);
    }

    let result = {
      name : c.name[0],
      path : c.path[0],
      ignore : c.ignore || false,
      group : c.group || [],
    }

    if( c.namespace && c.namespace.length ) {
      result.namespace = c.namespace[0];
    }

    if( result.ignore ) {
      return result;
    }

    let templateVars = await templateConfig.getVariables({
      config: c.config, 
      debug: opts.debug,
      quiet: opts.quiet,
      env
    });

    if( c.edit ) {
      c.edit.forEach(e => {
        if( !e.jsonpath ) {
          console.error(`No jsonpath defined for edit ${e}`);
          process.exit(1);
        }
        if( !e.value ) {
          console.error(`No value defined for edit ${e}`);
          process.exit(1);
        }
      });
      result.edit = c.edit.map(e => {
        let exp = templateConfig.render(e.jsonpath, templateVars);
        let value = templateConfig.render(e.value, templateVars);
        if( e.normalizePath ) {
          value = path.resolve(config.localDir, value);
        }
        return exp+"="+value;
      });
    }

    if( c.sourceMount && !opts.ignoreSourceMounts ) {
      result.sourceMount = c.sourceMount.map(m => this._makeAbsolute(templateConfig.render(m, templateVars)));
    }

    if( c.overlay ) {
      result.overlay = c.overlay.map(o => templateConfig.render(o, templateVars));
    }

    if( c.localDev && c.localDev.length && c.localDev[0] === true ) {
      result.localDev = true;
    } else if ( c.localDevRemote && c.localDevRemote.length && c.localDevRemote[0] === true ) {
      result.localDevRemote = true;
    }

    return result;
  }

  getServiceTemplate(config, templateName) {
    return config?.serviceTemplates?.[templateName] || {};
  }

  /**
   * @method listServices
   * @description List all named services in the local project config.  The groups, templates and
   * ignore properties are lists of {value, environments}, see _getServiceValues().
   *
   * @returns {Array<Object>} list of {name, path, groups, templates, environments, ignore}
   */
  listServices() {
    let c = config.data.local;
    if( !c ) {
      console.error(`Config file does not exist: ${config.localFile}`);
      process.exit(1);
    }

    return (c.services || [])
      .filter(service => service.name)
      .map(service => ({
        name : service.name,
        path : service.path,
        groups : this._getServiceValues(service, 'group'),
        templates : this._getServiceValues(service, 'template'),
        environments : Object.keys(service.environments || {}),
        ignore : this._getServiceValues(service, 'ignore').filter(item => item.value === true)
      }));
  }

  /**
   * @method listGroups
   * @description List all service groups in the local project config, including groups set by
   * service templates.
   *
   * @returns {Object} map of group name to list of {value, environments}, where value is the
   * service name and environments is empty if the service is always in the group
   */
  listGroups() {
    let groups = {};
    for( let service of this.listServices() ) {
      for( let group of service.groups ) {
        if( !groups[group.value] ) groups[group.value] = [];
        groups[group.value].push({value: service.name, environments: group.environments});
      }
    }
    return groups;
  }

  /**
   * @method _getServiceValues
   * @description Get the unique values of a service property, set directly or by a service
   * template, for the service and all of its environments.
   *
   * @param {Object} service service from the local project config
   * @param {String} property property name, ex: group
   * @returns {Array<Object>} list of {value, environments}.  environments is empty if the
   * value is not limited to certain environments
   */
  _getServiceValues(service, property) {
    let resolve = (item) => [...new Set([
      ...this._asArray(item?.[property]),
      ...this._asArray(item?.template)
        .flatMap(t => this._asArray(this.getServiceTemplate(config.data.local, t)[property]))
    ])];

    let values = resolve(service).map(value => ({value, environments: []}));
    let baseValues = values.map(item => item.value);

    for( let env in service.environments || {} ) {
      for( let value of resolve(service.environments[env]) ) {
        if( baseValues.includes(value) ) continue;
        let item = values.find(item => item.value === value);
        if( item ) item.environments.push(env);
        else values.push({value, environments: [env]});
      }
    }

    return values;
  }

  /**
   * @method kubeconfig
   * @description Inject a role kubeconfig into a k8s configmap so pods can talk to the
   * cluster.  The secret must name the role to use, ex: "kubeconfig": "admin".  Only that
   * role's file (~/.kube/{project}-{env}-{role}.yaml) is used, regardless of the role
   * selected with --role.  The file is fetched from the role's secret if it does not exist.
   *
   * @param {String} env environment name
   * @param {Object} secret secret definition from the project config
   * @returns {Promise<void>}
   */
  async kubeconfig(env, secret) {
    let corkKubeConfig = config.corkKubeConfig;
    let propertyName = secret.k8sName;
    let role = secret.kubeconfig;

    if( typeof role !== 'string' || !role ) {
      console.error(`Secret ${propertyName} must set kubeconfig to a role name, ex: "kubeconfig": "admin". `+
        `Config: ${config.localFile}`);
      process.exit(1);
    }

    if( corkKubeConfig.platform !== 'docker-desktop' && corkKubeConfig.platform !== 'microk8s' ) {
      console.error(`Kubeconfig injection only supported for docker-desktop and microk8s environments`);
      process.exit(1);
    }

    let roleOpts = {
      project: config.data.local.project,
      env: corkKubeConfig.kubeconfigEnv || env,
      environments: Object.keys(config.data.local.environments || {})
    };
    let roleError = kubeconfigs.getRoleError(role, roleOpts);
    if( roleError ) {
      console.error(`Secret ${propertyName}: ${roleError}`);
      process.exit(1);
    }

    let roleConfig = corkKubeConfig.kubeconfig?.roles?.[role] || {};
    let kubeconfigFile = kubeconfigs.getRoleFile(role, roleOpts);

    if( !fs.existsSync(kubeconfigFile) ) {
      if( !roleConfig.secret ) {
        console.error(`Kubeconfig for role ${role} not found: ${kubeconfigFile} does not exist `+
          `and no secret is configured for the role`);
        process.exit(1);
      }
      await kubeconfigs.fetch(roleConfig.secret, kubeconfigFile, corkKubeConfig);
    }

    let kubeconfig = kubeconfigs.read(kubeconfigFile);
    if( !kubeconfig ) {
      console.error(`Invalid kubeconfig file: ${kubeconfigFile}`);
      process.exit(1);
    }

    let contextName = roleConfig.context || kubeconfigs.getDefaultContext(kubeconfigFile);
    let context = (kubeconfig.contexts || []).find(c => c.name == contextName);
    let clusterName = context?.context?.cluster || contextName;
    let cluster = (kubeconfig.clusters || []).find(c => c.name == clusterName)?.cluster;

    if( !cluster ) {
      console.error(`Cluster for context ${contextName} not found in kubeconfig ${kubeconfigFile}`);
      process.exit(1);
    }
    // pods only get this file, make sure it points at the role context
    kubeconfig['current-context'] = contextName;

    // pods can not reach the host loopback address, use the docker desktop host name
    if( corkKubeConfig.platform === 'docker-desktop' ) {
      cluster.server = 'https://kubernetes.docker.internal:6443';
    }

    console.log(`Injecting kubeconfig into k8s configmap as ${colors.green(propertyName)}`);
    console.log(` - Using role ${colors.green(role)} kubeconfig: ${colors.green(kubeconfigFile)} (context ${contextName})`);

    try {
      let cFlag = kubectl.getContextNsFlags(true);
      await kubectl.exec(`kubectl create clusterrolebinding ${corkKubeConfig.namespace}-cluster-admin \
    ${cFlag} \
    --clusterrole=cluster-admin \
    --serviceaccount=${corkKubeConfig.namespace}:default`)
    } catch(e) {}

    let exists = (await kubectl.getConfigMaps()).includes(propertyName);

    let tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-kube-'));
    fs.writeFileSync(path.join(tmpdir, 'kubeconfig'), yaml.dump(kubeconfig));
    try {
      let cnsFlag = kubectl.getContextNsFlags();
      let manifest = yaml.load(await kubectl.exec(`kubectl create configmap ${propertyName} ${cnsFlag} --dry-run=client -o yaml --from-file=kubeconfig=${path.join(tmpdir, 'kubeconfig')}`));
      manifest.metadata.annotations = {[kubectl.DEPLOYED_AT_ANNOTATION]: new Date().toISOString()};
      delete manifest.metadata.creationTimestamp;
      await kubectl.exec(`kubectl ${exists ? 'replace' : 'create'} ${cnsFlag} -f -`, {}, {input: yaml.dump(manifest)});
    } finally {
      fs.rmSync(tmpdir, {recursive: true});
    }
  }

  _asArray(value) {
    if( value === undefined ) return [];
    if( Array.isArray(value) ) return value;
    return [value];
  }

  _merge(...args) {
    let out = {};
    for( let arg of args ) {
      if( !arg ) continue;
      for( let key in arg ) {
        if( out[key] ) {
          out[key].push(...this._asArray(arg[key]));
        } else {
          out[key] = this._asArray(arg[key]);
        };
      }
    }
    return out;
  }

  _makeAbsolute(p) {
    if( path.isAbsolute(p) ) return p;
    return path.resolve(config.localDir, p);
  }

}

const inst = new Deploy();
export default inst;