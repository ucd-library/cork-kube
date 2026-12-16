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

  async removeSecret(secret, currentSecrets, currentConfigMaps) {
    if( typeof secret === 'string' ) {
      secret = {
        name: secret,
        namespace: kubectl.runtimeParams?.namespace || 'default',
      }
    }

    let corkKubeConfig = config.corkKubeConfig;

    if( !currentSecrets ) {
      currentSecrets = await this.getCurrentSecrets([secret.namespace]);
    } 
    if( !currentConfigMaps ) {
      currentConfigMaps = await kubectl.getConfigMaps(corkKubeConfig);
    }
  
    if( currentSecrets.find(s => s.name === secret.name && s.namespace === secret.namespace) ) {
      console.log(colors.yellow(`Removing secret ${secret.namespace}.${secret.name}`));
      await kubectl.delete('secret', secret.name, {namespace: secret.namespace});
    } else if( currentConfigMaps.includes(secret.name) ) {
      console.log(colors.yellow(`Removing configMap ${secret.name}`));
      await kubectl.delete('configmap', secret.name, corkKubeConfig);
    } else {
      console.log(colors.yellow(`Secret ${secret.namespace}.${secret.name} not found, skipping removal`));
    }
  }

  async secrets() {
    let c = config.data.local;
    let corkKubeConfig = config.corkKubeConfig;

    let secrets = c?.secrets?.[corkKubeConfig?.env];
    let env = corkKubeConfig?.env;
    if( !secrets ) {
      if( corkKubeConfig.alias && c?.secrets?.[corkKubeConfig.alias] ) {
        console.log(`Using alias ${corkKubeConfig.alias} for environment secrets`);
        secrets = c.secrets[corkKubeConfig.alias];
        env = corkKubeConfig.alias;
      } else {
        console.error(`Secrets not found for environment ${corkKubeConfig.env}`);
        process.exit(1);
      }
    }

    let defaultNamespace = kubectl.runtimeParams?.namespace || 'default';
    let currentSecrets = await this.getCurrentSecrets(secrets.map(s => s.namespace || defaultNamespace));
    let currentConfigMaps = await kubectl.getConfigMaps(corkKubeConfig);

    for( let secret of secrets ) {
      secret = {
        name: secret.k8sName,
        namespace: secret.namespace || kubectl.runtimeParams?.namespace || 'default', 
      }

      await this.removeSecret(secret, currentSecrets, currentConfigMaps);
      await this.secret(secret.name, env);
    }
  }

  async secret(secretName, env) {
    let corkKubeConfig = config.corkKubeConfig;
    let c = config.data.local;

    let secrets = c?.secrets?.[env];
    if( !secrets ) {
      console.error(`Secrets not found for environment ${env}`);
      process.exit(1);
    }

    let secret = secrets.find(s => s.k8sName == secretName);
    if( !secret ) {
      console.error(`Secret ${secretName} not found in env ${env} in config: ${config.localFile}`);
      process.exit(1);
    }

    if( secret.kubeconfig ) {
      await this.kubeconfig(env, secret);
      return;
    }

    console.log(`Deploying secret ${colors.green(secret.k8sName)}`);

    if( secret.fromEnvFile === true ) {
      console.log(` - Adding env file secret ${colors.green(secret.k8sName)} from gcsm secret ${colors.green(secret.gcsmName)}`);
      let contents = await gcloud.getSecret(secret.gcsmName, corkKubeConfig);
      await kubectl.createEnvFileSecret(secret.k8sName, contents, corkKubeConfig);
      return;
    } else if( secret.tls ) {
      console.log(` - Adding tls secret ${secret.namespace ? secret.namespace+'.' : ''}${colors.green(secret.k8sName)} from gcsm secrets cert=${colors.green(secret.certGcsmName)} and key=${colors.green(secret.keyGcsmName)}`);
      let cert = await gcloud.getSecret(secret.certGcsmName, corkKubeConfig);
      let key = await gcloud.getSecret(secret.keyGcsmName, corkKubeConfig);
      await kubectl.createTlsSecret(secret.k8sName, key, cert, secret.namespace);
      return;
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-kube-'));
    
    try {
      let cliFlags = [];
      for( let mapping of secret.mappings ) {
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

      let output = await kubectl.createSecret(secret.k8sName, cliFlags, corkKubeConfig);
    } catch(e) {
      console.error(e);
    }

    fs.rmSync(tmpDir, {recursive: true});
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
      console.log(`Using alias ${colors.yellow(alias)} for service ${colors.yellow(serviceName)} environment, ${colors.yellow(env)} not found`);
      envConfig = service?.environments?.[alias];
    }
    if( !envConfig ) envConfig = {};

    if( !envConfig.overlay ) {
      if( alias ) {
        console.log(`No overlay specified in ${colors.yellow(env)} found for service ${colors.yellow(serviceName)}. Using ${colors.yellow(`overlay=${env},${alias}`)}`);
        envConfig.overlay = [env, alias];
      } else {
        console.log(`No overlay specified in ${colors.yellow(env)} found for service ${colors.yellow(serviceName)}. Using ${colors.yellow(`overlay=${env}`)}`);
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

    try {
      await kubectl.delete('configmap', propertyName);
    } catch(e) {}

    let tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-kube-'));
    fs.writeFileSync(path.join(tmpdir, 'kubeconfig'), yaml.dump(kubeconfig));
    try {
      let cnsFlag = kubectl.getContextNsFlags();
      await kubectl.exec(`kubectl create configmap ${propertyName} ${cnsFlag} --from-file=kubeconfig=${path.join(tmpdir, 'kubeconfig')}`);
    } catch(e) {
      console.error(e);
    }
    fs.rmSync(tmpdir, {recursive: true});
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