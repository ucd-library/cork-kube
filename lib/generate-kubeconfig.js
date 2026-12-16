import fs from 'fs';
import os from 'os';
import path from 'path';
import yaml from 'js-yaml';
import colors from 'colors';
import config from './config.js';
import gcloud from './gcloud.js';
import kubectl from './kubectl.js';
import kubeconfigs from './kubeconfig.js';
import prompt from './prompt.js';
import rbac from './rbac.js';

/**
 * @class GenerateKubeconfig
 * @description Creates project roles in a cluster and generates their kubeconfig files
 */
class GenerateKubeconfig {

  constructor() {
    this.ROLES_DIR = 'roles';
    this.TOKEN_TIMEOUT = 20; // seconds
  }

  /**
   * @method run
   * @description Create or update a role and generate its kubeconfig file.
   *
   * @param {String} env environment name
   * @param {String} role role name, prompted for if not provided
   * @param {Object} [opts={}] command options, see bin/cork-kube-kubeconfig.js
   * @returns {Promise<void>}
   */
  async run(env, role, opts={}) {
    this.loadConfig(opts);
    let project = config.data.local.project;
    let envConfig = config.getEnvironment(env);
    // an alias uses the roles of the aliased environment, so scope to that environments namespace
    if( envConfig.kubeconfigEnv !== env ) {
      env = envConfig.kubeconfigEnv;
      envConfig = config.getEnvironment(env);
    }

    if( !envConfig.namespace ) {
      this.exit(`No namespace defined for environment ${env} in config: ${config.localFile}`);
    }
    if( opts.grant && opts.preset && opts.preset !== 'custom' ) {
      this.exit(`--grant can only be used with the custom preset`);
    }

    if( !role ) role = await prompt.ask('Role name', {default: 'maintainer'});
    let context = {project, env, role, environments: Object.keys(config.data.local.environments)};
    let error = kubeconfigs.getRoleError(role, context);
    if( error ) this.exit(error);

    let account = rbac.getAccountName(context);
    // max length of a label value
    if( account.length > 63 ) {
      this.exit(`Service account name ${account} is longer than 63 characters, use a shorter role name`);
    }

    let file = kubeconfigs.getRoleFile(role, context);
    let rolesFile = path.join(config.localDir, this.ROLES_DIR, env, role+'.yaml');
    let {manifests, contents, action} = await this.getManifests(rolesFile, {
      account, role, namespace: envConfig.namespace, opts
    });

    if( opts.dryRun ) {
      prompt.close();
      console.log(contents);
      return;
    }

    let admin = await this.getAdmin(envConfig, file, opts);
    kubectl.setRuntimeParams({
      kubeconfigFile: admin.file,
      context: admin.context,
      namespace: envConfig.namespace
    });
    await this.checkAdmin(admin);

    console.log(`
Role:             ${colors.green(role)}
Environment:      ${colors.green(`${project} ${env}`)}
Namespace:        ${colors.green(envConfig.namespace)}
Cluster:          ${colors.green(admin.cluster.server)} (using ${admin.file})
Service account:  ${colors.green(rbac.ACCESS_NAMESPACE+'/'+account)}
RBAC yaml:        ${colors.green(rolesFile)} (${action})
Kubeconfig:       ${colors.green(file)}${fs.existsSync(file) ? ' (overwrite)' : ''}
Permissions:
${rbac.describe(manifests).map(l => '  - '+l).join('\n')}`);
    if( opts.rotate ) {
      console.log(colors.yellow(`\nExisting kubeconfig files for this role will stop working`));
    }
    console.log('');

    if( rbac.isClusterAdmin(manifests) ) {
      console.log(colors.red('This role has full control of the cluster, including all other apps.'));
      let answer = await prompt.ask(`Type the project name (${project}) to continue`);
      if( answer !== project ) this.exit('Aborted, no changes made.');
    } else if( !opts.yes && !await prompt.confirm('Continue?') ) {
      this.exit('Aborted, no changes made.');
    }

    if( action !== 'existing' ) {
      fs.mkdirSync(path.dirname(rolesFile), {recursive: true});
      fs.writeFileSync(rolesFile, contents);
      console.log(`Saved ${colors.green(rolesFile)}`);
    }

    try {
      await this.apply(manifests, {account, namespace: envConfig.namespace, rotate: opts.rotate});
      let token = await this.getToken(account);
      kubeconfigs.write(file, this.build({account, namespace: envConfig.namespace, token, cluster: admin.cluster}));
      console.log(`Saved ${colors.green(file)}`);
    } catch(e) {
      this.exit(`Failed to create role:\n${e.stderr || e.message}`);
    }

    await this.verify(file, account);

    let secret = envConfig.kubeconfig?.roles?.[role]?.secret || kubeconfigs.getSecretName(role, context);
    if( opts.upload && envConfig.project ) {
      await this.upload(secret, file, envConfig, opts);
    }
    prompt.close();

    if( !envConfig.kubeconfig?.roles?.[role] ) {
      console.log(`
Add the role to the ${colors.green(env)} environment in ${config.localFile}:

"kubeconfig" : {
  "roles" : {
    "${role}" : { "secret" : "${secret}" }
  }
}`);
    }
    console.log(`\nTo use this role run: ${colors.green(`cork-kube init ${env} ${role}`)}`);
  }

  /**
   * @method list
   * @description Print the configured and local roles for a project
   *
   * @param {String} env environment name, defaults to all environments
   * @param {Object} [opts={}]
   * @param {String} opts.output json or yaml
   */
  list(env, opts={}) {
    this.loadConfig(opts);
    let {project, environments} = config.data.local;
    if( env && !environments[env] ) {
      this.exit(`Environment ${env} not found in config: ${config.localFile}. Options: ${Object.keys(environments).join(', ')}`);
    }

    let result = {};
    for( let name of (env ? [env] : Object.keys(environments)) ) {
      let envConfig = environments[name];
      if( envConfig.alias && !envConfig.kubeconfig ) {
        result[name] = {alias: envConfig.alias};
        continue;
      }

      let context = {project, env: name, environments: Object.keys(environments)};
      let configured = envConfig.kubeconfig?.roles || {};
      let roles = new Set([...Object.keys(configured), ...kubeconfigs.findLocalRoles(context)]);

      result[name] = {};
      for( let role of roles ) {
        let file = kubeconfigs.getRoleFile(role, context);
        result[name][role] = {
          configured : configured[role] ? true : false,
          secret : configured[role]?.secret || null,
          file,
          local : fs.existsSync(file)
        };
      }
    }

    console.log(opts.output === 'json' ? JSON.stringify(result, null, 2) : yaml.dump(result));
  }

  /**
   * @method loadConfig
   * @description Load the project config file, exits if it does not exist
   *
   * @param {Object} opts
   * @param {String} opts.config path to config file
   * @param {String} opts.project project name
   */
  loadConfig(opts={}) {
    config.init(opts.config, {project: opts.project});
    if( !config.data.local ) {
      this.exit(`Config file does not exist: ${config.localFile}`);
    }
    if( !config.data.local.project ) {
      this.exit(`Project name not found in config: ${config.localFile}`);
    }
  }

  /**
   * @method getManifests
   * @description Get the RBAC manifests for a role.  An existing file in the project is used
   * as is, unless new permissions are requested.
   *
   * @param {String} rolesFile path to the RBAC yaml file in the project
   * @param {Object} params
   * @param {String} params.account service account name
   * @param {String} params.role role name
   * @param {String} params.namespace app namespace
   * @param {Object} params.opts command options
   * @returns {Promise<Object>} {manifests, contents, action}
   */
  async getManifests(rolesFile, params={}) {
    let {account, role, namespace, opts} = params;
    let exists = fs.existsSync(rolesFile);

    if( exists && !opts.preset && !opts.grant ) {
      let contents = fs.readFileSync(rolesFile, 'utf8');
      let manifests, error;
      try {
        manifests = rbac.parse(contents);
        error = rbac.getError(manifests, account);
      } catch(e) {
        error = e.message;
      }
      if( error ) this.exit(`Invalid RBAC yaml ${rolesFile}: ${error}`);

      let other = manifests.find(m =>
        ['Role', 'RoleBinding'].includes(m.kind) && m.metadata?.namespace !== namespace
      );
      if( other ) {
        console.warn(colors.yellow(`Warning: ${other.kind} ${other.metadata?.name} is for namespace ${other.metadata?.namespace}, the environment uses ${namespace}`));
      }
      return {manifests, contents, action: 'existing'};
    }

    let preset = opts.preset || (opts.grant ? 'custom' : null);
    if( !preset ) {
      preset = await prompt.choose(
        'Permissions',
        Object.keys(rbac.PRESETS).map(value => ({value, description: rbac.PRESETS[value].description})),
        {default: rbac.PRESETS[role] ? role : 'maintainer'}
      );
    }

    let grants = rbac.PRESETS[preset].grants;
    if( preset === 'custom' ) {
      grants = opts.grant ? this.parseGrants(opts.grant) : await this.askGrants();
      if( !Object.values(grants).some(level => level !== 'none') ) {
        this.exit('At least one permission is required');
      }
    }

    let manifests = rbac.build({account, namespace, preset, grants});

    if( exists && !opts.dryRun && !opts.yes ) {
      if( !await prompt.confirm(`${rolesFile} exists, replace it?`) ) {
        this.exit('Aborted, no changes made.');
      }
    }
    return {manifests, contents: rbac.stringify(manifests), action: exists ? 'replace' : 'new'};
  }

  /**
   * @method parseGrants
   * @description Parse the grant option, exits if invalid
   *
   * @param {String} str grant option
   * @returns {Object} map of group name to level
   */
  parseGrants(str) {
    try {
      return rbac.parseGrants(str);
    } catch(e) {
      this.exit(e.message);
    }
  }

  /**
   * @method askGrants
   * @description Prompt for the access level of each group of resources
   *
   * @returns {Promise<Object>} map of group name to level
   */
  async askGrants() {
    let grants = {};
    for( let name in rbac.GROUPS ) {
      grants[name] = await prompt.choose(
        `${name} (${rbac.GROUPS[name].description})`,
        rbac.LEVELS.map(value => ({value})),
        {default: name === 'secrets' ? 'none' : 'read'}
      );
    }
    return grants;
  }

  /**
   * @method getAdmin
   * @description Get the kubeconfig used to create the role, prompting if not provided
   *
   * @param {Object} envConfig environment config
   * @param {String} roleFile kubeconfig file being generated, not offered as an option
   * @param {Object} opts command options
   * @returns {Promise<Object>} {file, context, cluster}
   */
  async getAdmin(envConfig, roleFile, opts={}) {
    let file = opts.adminKubeconfig;
    if( !file ) {
      let files = fs.existsSync(kubeconfigs.DIR) ? fs.readdirSync(kubeconfigs.DIR) : [];
      files = files
        .map(f => path.join(kubeconfigs.DIR, f))
        .filter(f => f !== roleFile && kubeconfigs.read(f));

      let isDefault = envConfig.platform !== 'microk8s' && files.includes(kubectl.DEFAULT_KUBECONFIG);
      file = await prompt.choose(
        'Kubeconfig with cluster admin access, used to create the role (number or path)',
        files.map(value => ({value})),
        {allowOther: true, default: isDefault ? kubectl.DEFAULT_KUBECONFIG : undefined}
      );
    }
    file = path.resolve(file.replace(/^~(?=\/)/, os.homedir()));

    let contents = kubeconfigs.read(file);
    if( !contents ) this.exit(`Not a kubeconfig file: ${file}`);

    let names = contents.contexts.map(c => c.name);
    let context = opts.adminContext;
    if( !context && names.length === 1 ) {
      context = names[0];
    } else if( !context ) {
      let {platform, project, zone, cluster} = envConfig;
      let expected = platform === 'gke' ? `gke_${project}_${zone}_${cluster}` : platform;
      context = await prompt.choose(
        'Context',
        names.map(value => ({value})),
        {default: names.includes(expected) ? expected : undefined}
      );
    }

    let contextConfig = contents.contexts.find(c => c.name === context)?.context;
    if( !contextConfig ) {
      this.exit(`Context ${context} not found in ${file}. Options: ${names.join(', ')}`);
    }
    let cluster = (contents.clusters || []).find(c => c.name === contextConfig.cluster);
    if( !cluster?.cluster?.server ) {
      this.exit(`Cluster for context ${context} not found in ${file}`);
    }

    return {file, context, cluster: {name: cluster.name, server: cluster.cluster.server}};
  }

  /**
   * @method checkAdmin
   * @description Check the admin kubeconfig can create roles.  Kubernetes only allows giving
   * permissions you already have, so full access is required.
   *
   * @param {Object} admin {file, context}
   * @returns {Promise<void>}
   */
  async checkAdmin(admin) {
    try {
      await kubectl.exec(`kubectl auth can-i '*' '*' --all-namespaces --request-timeout=10s ${kubectl.getContextNsFlags(true)}`);
    } catch(e) {
      let denied = (e.stdout || '').trim() === 'no';
      this.exit(denied ?
        `Context ${admin.context} in ${admin.file} does not have cluster admin access` :
        `Unable to connect to the cluster with ${admin.file}:\n${e.stderr || e.message}`
      );
    }
  }

  /**
   * @method apply
   * @description Create the namespaces and apply the RBAC manifests
   *
   * @param {Array<Object>} manifests
   * @param {Object} params
   * @param {String} params.account service account name
   * @param {String} params.namespace app namespace
   * @param {Boolean} params.rotate recreate the service account so a new token is created
   * @returns {Promise<void>}
   */
  async apply(manifests, params={}) {
    let {account, namespace, rotate} = params;

    for( let name of [rbac.ACCESS_NAMESPACE, namespace] ) {
      let flags = kubectl.getContextNsFlags(true);
      let found = await kubectl.exec(`kubectl get namespace ${name} --ignore-not-found -o name ${flags}`);
      if( !found.trim() ) {
        console.log(`Creating namespace ${colors.green(name)}`);
        await kubectl.createNamespace(name);
      }
    }

    await this.prune(manifests, account);

    if( rotate ) {
      // the token is generated from the account uid and secret name, recreating just the secret
      // gives back the same token.  Removing the account also removes its token.
      console.log(`Removing existing service account and token`);
      let flags = kubectl.getContextNsFlags(false, rbac.ACCESS_NAMESPACE);
      await kubectl.exec(`kubectl delete serviceaccount ${account} --ignore-not-found ${flags}`);
      await kubectl.exec(`kubectl delete secret ${rbac.getTokenName(account)} --ignore-not-found ${flags}`);
    }

    for( let manifest of manifests ) {
      console.log(`Applying ${manifest.kind} ${colors.green(manifest.metadata.name)}`);
      await kubectl.apply(manifest, {stdin: true}, {namespace: '_file_default_'});
    }
  }

  /**
   * @method prune
   * @description Remove permissions previously created for the service account that are no
   * longer in the manifests.  Otherwise reducing a roles access would leave the old access.
   *
   * @param {Array<Object>} manifests
   * @param {String} account service account name
   * @returns {Promise<void>}
   */
  async prune(manifests, account) {
    let output = await kubectl.exec(`kubectl get rolebindings,clusterrolebindings,roles --all-namespaces -l ${rbac.ACCOUNT_LABEL}=${account} -o json ${kubectl.getContextNsFlags(true)}`);

    for( let item of JSON.parse(output).items ) {
      let {name, namespace} = item.metadata;
      let keep = manifests.find(m =>
        m.kind === item.kind && m.metadata.name === name && m.metadata.namespace === namespace
      );
      if( keep ) continue;

      console.log(`Removing ${item.kind} ${colors.yellow(name)}, no longer in the RBAC yaml`);
      let flags = namespace ? kubectl.getContextNsFlags(false, namespace) : kubectl.getContextNsFlags(true);
      await kubectl.exec(`kubectl delete ${item.kind.toLowerCase()} ${name} ${flags}`);
    }
  }

  /**
   * @method getToken
   * @description Wait for Kubernetes to add the token to the service account secret
   *
   * @param {String} account service account name
   * @returns {Promise<Object>} {token, ca}, ca is base64 encoded
   */
  async getToken(account) {
    let name = rbac.getTokenName(account);
    let flags = kubectl.getContextNsFlags(false, rbac.ACCESS_NAMESPACE);

    for( let i = 0; i < this.TOKEN_TIMEOUT; i++ ) {
      let {data} = JSON.parse(await kubectl.exec(`kubectl get secret ${name} -o json ${flags}`));
      if( data?.token && data['ca.crt'] ) {
        return {
          token : Buffer.from(data.token, 'base64').toString('utf8'),
          ca : data['ca.crt']
        };
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error(`Timed out waiting for a token in secret ${rbac.ACCESS_NAMESPACE}/${name}`);
  }

  /**
   * @method build
   * @description Build the kubeconfig for a service account
   *
   * @param {Object} params
   * @param {String} params.account service account name
   * @param {String} params.namespace app namespace
   * @param {Object} params.token {token, ca}
   * @param {Object} params.cluster {name, server}
   * @returns {Object} kubeconfig
   */
  build(params={}) {
    let {account, namespace, token, cluster} = params;
    return {
      apiVersion : 'v1',
      kind : 'Config',
      clusters : [{
        name : cluster.name,
        cluster : {'certificate-authority-data': token.ca, server: cluster.server}
      }],
      contexts : [{
        name : account,
        context : {cluster: cluster.name, namespace, user: account}
      }],
      'current-context' : account,
      users : [{name: account, user: {token: token.token}}]
    };
  }

  /**
   * @method verify
   * @description Check the generated kubeconfig can authenticate with the cluster
   *
   * @param {String} file kubeconfig file
   * @param {String} account service account name, also the context name
   * @returns {Promise<void>}
   */
  async verify(file, account) {
    kubectl.setRuntimeParams({kubeconfigFile: file, context: account});
    let user = await kubectl.getCurrentUser();
    if( user !== `system:serviceaccount:${rbac.ACCESS_NAMESPACE}:${account}` ) {
      this.exit(`Generated kubeconfig was not able to authenticate with the cluster${user ? ', user: '+user : ''}`);
    }
    console.log(`Verified access as ${colors.green(user)}`);
  }

  /**
   * @method upload
   * @description Store the kubeconfig in Google Cloud Secret Manager
   *
   * @param {String} secret secret name
   * @param {String} file kubeconfig file
   * @param {Object} envConfig environment config
   * @param {Object} opts command options
   * @returns {Promise<void>}
   */
  async upload(secret, file, envConfig, opts={}) {
    if( !opts.yes && !await prompt.confirm(`Store in Google Cloud project ${envConfig.project} as secret ${secret}?`) ) {
      console.log('Skipping upload');
      return;
    }

    try {
      let created = await gcloud.setSecret(secret, fs.readFileSync(file, 'utf8'), {
        project: envConfig.project,
        account: config.data.global?.[config.data.local.project]?.account
      });
      console.log(`${created ? 'Created' : 'Added new version to'} secret ${colors.green(secret)}`);
    } catch(e) {
      this.exit(`The role and ${file} were created, but storing the secret failed:\n${e.stderr || e.message}`);
    }
  }

  /**
   * @method exit
   * @description Print an error and exit the process
   *
   * @param {String} message
   */
  exit(message) {
    prompt.close();
    console.error(message);
    process.exit(1);
  }

}

const inst = new GenerateKubeconfig();
export default inst;
