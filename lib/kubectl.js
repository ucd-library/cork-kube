import exec from './exec.js'
import yaml from 'js-yaml';
import path from 'path';
import fs from 'fs';
import os from 'os';

class KubectlWrapper {

  constructor() {
    this.DEFAULT_KUBECONFIG = path.join(os.homedir(), '.kube', 'config');
    // this.kubeconfigFile = null;
    this.runtimeParams = {};
    this.MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by';
    this.MANAGED_BY_VALUE = 'cork-kube';
    this.DEPLOYED_AT_ANNOTATION = 'cork-kube/deployed-at';
  }

  setRuntimeParams(opts={}) {
    if( opts.kubeconfigFile ) {
      this.runtimeParams.kubeconfigFile = opts.kubeconfigFile;
    }
    if( opts.context ) {
      this.runtimeParams.context = opts.context;
    }
    if( opts.namespace ) {
      this.runtimeParams.namespace = opts.namespace;
    }
  }

  async getConfig() {
    let context = '';
    let namespace = '';
    let user = '';

    try {
      context = await this.getCurrentContext();
    } catch(e) {
      context = e.message;
    }
    try {
      namespace = await this.getNamespace();
    } catch(e) {
      namespace = e.message;
    }
    try {
      user = await this.getCurrentUser();
    } catch(e) {
      user = e.message;
    }

    return {
      context,
      namespace,
      user,
      kubeconfigFile : process.env.KUBECONFIG || this.kubeconfigFile
    }
  }

  async setContext(context) {
    // ensure the current default context is blank so we never accendentally use it
    await exec(`kubectl config unset current-context`);
    return exec(`kubectl ${this.getKubeconfigFlag()} config use-context ${context}`);
  }

  async getContexts() {
    let {stdout} = await exec(`kubectl ${this.getKubeconfigFlag()} config view -o jsonpath="{.contexts[*].name}"`);
    return stdout.split(' ').map(c => c.trim());
  }

  setNamespace(namespace) {
    return exec(`kubectl ${this.getKubeconfigFlag()} config set-context --current --namespace=${namespace}`);
  }

  async getCurrentContext() {
    try {
      let {stdout} = await exec(`kubectl ${this.getKubeconfigFlag()} config current-context`);
      return stdout.trim();
    } catch(e) {}

    return null;
  }

  async getNamespace(opts={}) {
    let cnsFlags = this.getContextNsFlags(true);
    let {stdout} = await exec(`kubectl config view ${cnsFlags} --minify --output 'jsonpath={..namespace}'`);
    return stdout.trim();
  }

  async getCurrentUser(opts={}) {
    try {
      let cnsFlags = this.getContextNsFlags(true);
      // if you don't have access, requests can take a long time, so we set a timeout
      let {stdout} = await exec(`kubectl auth whoami ${cnsFlags} --request-timeout=5s -o=jsonpath="{.status.userInfo.username}"`);
      return stdout.trim();
    } catch(e) {
      return '';
    }
  }

  async getNamespaces(opts={}) {
    try {
      let cnsFlags = this.getContextNsFlags(true);
      let {stdout} = await exec(`kubectl get namespaces ${cnsFlags} -o jsonpath="{.items[*].metadata.name}"`);
      return stdout.split(' ').map(n => n.trim());
    } catch(e) {}
    return [];
  }

  /**
   * @method getSecrets
   * @description List the secrets in a namespace
   *
   * @param {Object} [opts={}]
   * @param {String} [opts.namespace] namespace to list.  Defaults to the runtime namespace
   * @returns {Promise<Array<Object>>} list of {namespace, name}
   */
  async getSecrets(opts={}) {
    let cnsFlags = this.getContextNsFlags(false, opts.namespace);
    let {stdout} = await exec(`kubectl get secrets ${cnsFlags} -o jsonpath="{range .items[*]}{.metadata.namespace}:{.metadata.name} {end}"`);
    return stdout.split(' ')
      .map(n => n.trim())
      .filter(n => n)
      .map(n => {
        n = n.split(':');
        return {
          namespace: n[0],
          name: n[1]
        };
      });
  }

  /**
   * @method getSecretsDetail
   * @description List the secrets in a namespace with their full metadata and type.
   * The secret data is removed from the result.
   *
   * @param {Object} [opts={}]
   * @param {String} [opts.namespace] namespace to list.  Defaults to the runtime namespace
   * @returns {Promise<Array<Object>>} list of kubernetes Secret objects, without data.  The
   * key names are kept as a keys array and the last update time as updated.
   */
  async getSecretsDetail(opts={}) {
    let cnsFlags = this.getContextNsFlags(false, opts.namespace);
    let stdout = await this.exec(`kubectl get secrets ${cnsFlags} --show-managed-fields -o json`);
    return (JSON.parse(stdout).items || []).map(item => {
      item.keys = Object.keys(item.data || {});
      item.updated = this.getUpdatedTime(item);
      delete item.data;
      delete item.stringData;
      delete item.metadata.managedFields;
      return item;
    });
  }

  /**
   * @method getWorkloads
   * @description List the workloads (deployments, statefulsets, daemonsets, jobs, cronjobs
   * and pods) in a namespace
   *
   * @param {Object} [opts={}]
   * @param {String} [opts.namespace] namespace to list.  Defaults to the runtime namespace
   * @returns {Promise<Array<Object>>} list of kubernetes objects
   */
  async getWorkloads(opts={}) {
    let cnsFlags = this.getContextNsFlags(false, opts.namespace);
    let stdout = await this.exec(`kubectl get deployments,statefulsets,daemonsets,jobs,cronjobs,pods ${cnsFlags} -o json`);
    return JSON.parse(stdout).items || [];
  }

  async getConfigMaps(opts={}) {
    let cnsFlags = this.getContextNsFlags();
    let {stdout} = await exec(`kubectl get configmaps ${cnsFlags} -o jsonpath="{.items[*].metadata.name}"`);
    return stdout.split(' ').map(n => n.trim());
  }

  /**
   * @method getConfigMapsDetail
   * @description List the config maps in a namespace with their key names and last
   * update time, without data
   *
   * @param {Object} [opts={}]
   * @param {String} [opts.namespace] namespace to list.  Defaults to the runtime namespace
   * @returns {Promise<Array<Object>>} list of {name, created, updated, keys}
   */
  async getConfigMapsDetail(opts={}) {
    let cnsFlags = this.getContextNsFlags(false, opts.namespace);
    let stdout = await this.exec(`kubectl get configmaps ${cnsFlags} --show-managed-fields -o json`);
    return (JSON.parse(stdout).items || []).map(item => ({
      name : item.metadata.name,
      created : item.metadata.creationTimestamp,
      updated : this.getUpdatedTime(item),
      keys : [...Object.keys(item.data || {}), ...Object.keys(item.binaryData || {})]
    }));
  }

  /**
   * @method getUpdatedTime
   * @description Get when an object was last updated.  Kubernetes does not store this
   * directly.  Uses the cork-kube deployed-at annotation if set, otherwise the newest
   * managedFields time (only changes when the data changes), otherwise the creation time.
   *
   * @param {Object} item kubernetes object, read with --show-managed-fields
   * @returns {String|null} ISO timestamp
   */
  getUpdatedTime(item) {
    let deployedAt = item.metadata?.annotations?.[this.DEPLOYED_AT_ANNOTATION];
    if( deployedAt ) return deployedAt;

    let times = (item.metadata?.managedFields || [])
      .map(f => f.time)
      .filter(t => t)
      .sort();
    return times.pop() || item.metadata?.creationTimestamp || null;
  }

  async applyConfigMap(name, envContents) {
    let cnsFlags = this.getContextNsFlags();
    return exec(`kubectl create configmap ${cnsFlags} ${name} --from-env-file=/dev/stdin <<EOF
${envContents}
EOF`);
  }

  async restart(type, name, opts={}) {
    let cnsFlags = this.getContextNsFlags();
    return exec(`kubectl rollout restart ${cnsFlags} ${type} ${name}`);
  }

  /**
   * @method getRunningPodByTag
   * @description Get the id of the running pod by the tag.  The tag is the
   * label selector to find the pod.  If no tag is provided, it will default to
   * 'app'.  The pod must be in the 'running' state.
   * 
   * 
   * @param {String} name tag value
   * @param {String} tag tag name.  Defaults to 'app'
   * @returns {Promise<String>} pod id
   */
  async getRunningPodByTag(name, tag='app', opts={}) {
    let cnsFlags = this.getContextNsFlags();
    let {stdout} = await exec(`kubectl get pods ${cnsFlags} --selector=${tag}=${name} --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}'`);
    return stdout.trim();
  };

  async getPodsByTag(name, tag='app', opts={}) {
    let cnsFlags = this.getContextNsFlags();
    let {stdout} = await exec(`kubectl get pods ${cnsFlags} --selector=${tag}=${name} -o json`);
    return JSON.parse(stdout.trim());
  };

  createNamespace(namespace, opts={}) {
    let cFlag = this.getContextNsFlags(true);
    return exec(`kubectl create namespace ${cFlag} ${namespace}`);
  }

  delete(type, name, opts={}) {
    let cnsFlags = this.getContextNsFlags(false, opts.namespace);
    return exec(`kubectl delete ${cnsFlags} ${type} ${name}`);
  }

  /**
   * @method createEnvFileSecret
   * @description Create or replace a generic secret from env file contents
   *
   * @param {String} name secret name
   * @param {String} envContents env file contents, KEY=VALUE lines
   * @param {Object} [opts={}]
   * @param {String} [opts.namespace] namespace for the secret.  Defaults to the runtime namespace
   * @param {Boolean} [opts.exists] true if the secret already exists and should be replaced
   * @returns {Promise<String>} kubectl output
   */
  async createEnvFileSecret(name, envContents, opts={}) {
    let cnsFlags = this.getContextNsFlags(false, opts.namespace);
    let {stdout} = await exec(`kubectl create secret generic ${cnsFlags} ${name} --dry-run=client -o yaml --from-env-file=/dev/stdin <<EOF
${envContents}
EOF`);
    return this.applySecretManifest(stdout, opts);
  }

  /**
   * @method createTlsSecret
   * @description Create or replace a tls secret
   *
   * @param {String} name secret name
   * @param {String} key tls private key (PEM)
   * @param {String} cert tls certificate (PEM)
   * @param {Object} [opts={}]
   * @param {String} [opts.namespace] namespace for the secret.  Defaults to the runtime namespace
   * @param {Boolean} [opts.exists] true if the secret already exists and should be replaced
   * @returns {Promise<String>} kubectl output
   */
  async createTlsSecret(name, key, cert, opts={}) {
    let cnsFlags = this.getContextNsFlags(false, opts.namespace);
    let args = {
      env : {
        ...process.env,
        TLS_KEY : key,
        TLS_CRT : cert
      }
    }

    let {stdout} = await exec(`kubectl create secret tls ${cnsFlags} ${name} --dry-run=client -o yaml --cert=<(echo "$TLS_CRT") --key=<(echo "$TLS_KEY")`, args);
    return this.applySecretManifest(stdout, opts);
  }

  /**
   * @method createSecret
   * @description Create or replace a generic secret from a list of files
   *
   * @param {String} name secret name
   * @param {Array<Object>} files list of {file, property, fromEnvFile}
   * @param {Object} [opts={}]
   * @param {String} [opts.namespace] namespace for the secret.  Defaults to the runtime namespace
   * @param {Boolean} [opts.exists] true if the secret already exists and should be replaced
   * @returns {Promise<String>} kubectl output
   */
  async createSecret(name, files, opts={}) {
    let cnsFlags = this.getContextNsFlags(false, opts.namespace);

    let fileStr = files.map(f => {
      let flag = f.fromEnvFile ? '--from-env-file' : '--from-file';
      return `${flag}=${f.file}`;
    }).join(' ');
    let manifest = await this.exec(`kubectl create secret generic ${cnsFlags} ${name} --dry-run=client -o yaml ${fileStr}`);
    return this.applySecretManifest(manifest, opts);
  }

  /**
   * @method applySecretManifest
   * @description Create or replace a secret from a manifest.  The secret is labeled as
   * managed by cork-kube and annotated with the deploy time.  Replace overwrites the whole secret, so keys that are no
   * longer in the manifest are removed, without deleting the secret first.
   *
   * @param {String} manifest secret yaml, ex: output of kubectl create secret --dry-run=client -o yaml
   * @param {Object} [opts={}]
   * @param {String} [opts.namespace] namespace for the secret.  Defaults to the runtime namespace
   * @param {Boolean} [opts.exists] true if the secret already exists and should be replaced
   * @returns {Promise<String>} kubectl output
   */
  async applySecretManifest(manifest, opts={}) {
    let secret = yaml.load(manifest);
    if( !secret.metadata ) secret.metadata = {};
    if( !secret.metadata.labels ) secret.metadata.labels = {};
    secret.metadata.labels[this.MANAGED_BY_LABEL] = this.MANAGED_BY_VALUE;
    if( !secret.metadata.annotations ) secret.metadata.annotations = {};
    secret.metadata.annotations[this.DEPLOYED_AT_ANNOTATION] = new Date().toISOString();
    delete secret.metadata.creationTimestamp;

    let cnsFlags = this.getContextNsFlags(false, opts.namespace);
    let action = opts.exists ? 'replace' : 'create';
    return this.exec(`kubectl ${action} ${cnsFlags} -f -`, {}, {input: yaml.dump(secret)});
  }

  /**
   * @method apply
   * @description Apply a kubernetes configuration.  Can be file or stdin. Stdin can be a 
   * json object or yaml string. Returns the json output of the apply command.
   * 
   * @param {String|Object} file file path or stdin contents 
   * @param {Object} config flags to control input type 
   * @param {Boolean} config.stdin true if file is configuration json or yaml string
   * @param {Boolean} config.isJson true if file is json object.  If input file is json object,
   * it will be converted to yaml string without the need of this flag.
   * @returns {Promise<Object>}
   */
  async apply(file, config, opts={}) {
    if( !config ) config = {};
    if( config.isJson || typeof file === 'object' ) {
      file = yaml.dump(file);
    }
    let cnsFlags = this.getContextNsFlags(false, opts.namespace);

    let output = '';
    if ( config.stdin ) {
      output = await this.exec(`kubectl apply ${cnsFlags} -f - -o json`, {}, { input: file });
    } else {
      output = await this.exec(`kubectl apply ${cnsFlags} -f ${file} -o json`);
    }

    return JSON.parse(output);
  }

  async stop(type, opts={}) {
    let cnsFlags = this.getContextNsFlags();
    return this.exec(`kubectl delete ${type}s ${cnsFlags} --all`);
  }

  async exec(command, args={}, options) {
    let {stdout, stderr} = await exec(command, args, options);
    // JM - commenting this out as some kubectl commands output warnings to stderr
    // Specifically: Warning: spec.SessionAffinity is ignored for headless services
    // Need to revisit later if this causes issues.
    // if( stderr ) {
    //   throw new Error(stderr);
    // }
    return stdout;
  }

  /**
   * @method getKustomizeTemplates
   * @description Get the kustomize template as a json object.  The template
   * can be in the base or overlay directory.
   * 
   * @param {String} template service template name
   * @param {String} overlay overlay name.  defaults to null which will use the base template.
   * @returns 
   */
  async renderKustomizeTemplates(template, overlay=null) {
    let templatePath;
    let usedOverlay;
    let name = path.basename(template);

    // find the overlay template
    if( overlay ) {
      let overlays = overlay;
      if( !Array.isArray(overlays) ) {
        overlays = overlays.split(',').map(o => o.trim());
      }

      for( overlay of overlays ) {
        templatePath = path.join(template, 'overlays', overlay);

        // revert to base template if overlay does not exist
        if( !fs.existsSync(templatePath) ) {
          templatePath = null;
        } else {
          usedOverlay = overlay
          break;
        }
      }
    }

    if( !templatePath ) {
      templatePath = path.join(template, 'base');
      if( fs.existsSync(templatePath) ) {
        usedOverlay = 'base';
      } else if( fs.existsSync(path.join(template, 'kustomization.yaml') || fs.existsSync(path.join(template, 'kustomization.yml')) ) ) {
        templatePath = template;
        usedOverlay = '_none_';
      } else {
        throw new Error(`Template ${template} not found`);
      }
    }

    let yamlStr = await this.exec(`kubectl kustomize ${templatePath}`);
    return {
      templates : yamlStr.split('---\n').map(t => yaml.load(t)),
      templatePath,
      usedOverlay, name
    }
  }

  getContextNsFlags(contextOnly=false, namespace=null) {
    let flags = [];
    if( this.runtimeParams.kubeconfigFile ) {
      flags.push(this.getKubeconfigFlag());
    }
    if( this.runtimeParams.context ) {
      flags.push(`--context=${this.runtimeParams.context}`);
    }

    namespace = namespace || this.runtimeParams.namespace;
    if( namespace && contextOnly === false ) {
      if( namespace === 'ALL' ) {
        flags.push('--all-namespaces');
      } else if( namespace !== '_file_default_' ) {
        flags.push(`--namespace=${namespace}`);
      }
    }
    return flags.join(' ');
  }

  getKubeconfigFlag() {
    return this.runtimeParams.kubeconfigFile ? 
      `--kubeconfig=${this.runtimeParams.kubeconfigFile}` : '';
  }

}

const instance = new KubectlWrapper();
export default instance;