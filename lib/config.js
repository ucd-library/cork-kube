import path from 'path';
import fs from 'fs';
import os from 'os';
import colors from 'colors';

class Config {

  constructor() {
    this.DASHBOARD_URL = 'https://raw.githubusercontent.com/kubernetes/dashboard/v2.7.0/aio/deploy/recommended.yaml';
    this.CONFIG_FILE_NAME = '.cork-kube-config';
    this.BUILD_DIR = '.cork-kube-build';
    this.LOCAL_DEV_REGISTERY = 'localhost/local-dev';

    this.BUILD_ROOT = path.join(os.homedir(), this.BUILD_DIR);
    this.BUILD_CONFIG_FILE = path.join(this.BUILD_ROOT, 'config.json');
    this.ROOT_CONFIG = path.join(os.homedir(), this.CONFIG_FILE_NAME);
  
    this.data = {
      global : null, // global home directory file
      local : null, // local project directory file
      build : null // build config file
    }
  }

  init(localFile, opts={}) {
    if( !fs.existsSync(this.BUILD_ROOT) ) {
      fs.mkdirSync(this.BUILD_ROOT);
    }
    this.data.build = this.load(this.BUILD_CONFIG_FILE) || {};

    this.data.global = this.load(this.ROOT_CONFIG);

    if( !localFile && opts.project ) {
      let projectConfigFile = this.data.global?.[opts.project]?.config;
      if( !projectConfigFile ) {
        console.error(`Project ${opts.project} not found in global config. Options: ${Object.keys(this.data.global).join(', ')}`);
        process.exit(1);
      }

      localFile = projectConfigFile;
    } else if( !localFile ) {
      localFile = path.resolve(process.cwd(), this.CONFIG_FILE_NAME);
    } else {
      if( !path.isAbsolute(localFile) ) {
        localFile = path.resolve(process.cwd(), localFile);
      }
    }

    if( fs.existsSync(localFile) && fs.lstatSync(localFile).isDirectory() ) {
      localFile = path.join(localFile, this.CONFIG_FILE_NAME);
    }

    this.data.local = this.load(localFile);

    // init paths for services
    if( this.data?.local?.services ) {
      this.data?.local?.services.forEach(service => {
        if( !service.path ) {
          return;
        }
        service.path = path.resolve(path.dirname(localFile), service.path);
        service.name = path.basename(service.path);
      });
    }

    this.localFile = localFile;
    this.localDir = path.dirname(localFile);

    this.initialized = true;
  }

  saveGlobal() {
    fs.writeFileSync(this.ROOT_CONFIG, JSON.stringify(this.data.global, null, 2));
    fs.writeFileSync(this.BUILD_CONFIG_FILE, JSON.stringify(this.data.build, null, 2));
  }

  /**
   * @method getEnvironment
   * @description Get an environment from the local project config, with alias properties
   * merged in.  Exits the process if the environment does not exist.
   *
   * @param {String} env environment name
   * @returns {Object} environment config
   */
  getEnvironment(env) {
    let environments = this.data.local.environments || {};
    if( !environments[env] ) {
      console.error(`Environment ${env} not found in config: ${this.localFile}. Options: ${Object.keys(environments).join(', ')}`);
      process.exit(1);
    }

    let envConfig = environments[env];
    // environment name used for role kubeconfig files
    let kubeconfigEnv = env;

    if( envConfig.alias ) {
      let alias = envConfig.alias;
      if( !environments[alias] ) {
        console.error(`Alias config ${alias} not found in config: ${this.localFile}`);
        process.exit(1);
      }

      console.log(` - Alias for: ${colors.green(alias)}`);

      // same credentials as the aliased environment, unless they are overridden
      if( !envConfig.kubeconfig ) kubeconfigEnv = alias;
      envConfig = Object.assign({}, environments[alias], envConfig);
    }

    envConfig.env = env;
    envConfig.kubeconfigEnv = kubeconfigEnv;
    return envConfig;
  }

  /**
   * @method getProjectEntry
   * @description Find a project entry in the global config.  Matches first by
   * project name, then by the registered .cork-kube-config file living inside
   * the provided directory.
   *
   * @param {Object} opts
   * @param {String} opts.name project name (build registry or cork-kube project name)
   * @param {String} opts.dir local directory of the project
   * @returns {Object|null} {project, entry} or null if not found
   */
  getProjectEntry(opts={}) {
    let global = this.data.global || {};

    if( opts.name && global[opts.name] && typeof global[opts.name] === 'object' ) {
      return {project: opts.name, entry: global[opts.name]};
    }

    if( opts.dir ) {
      let dir = path.resolve(opts.dir);
      for( let project in global ) {
        let entry = global[project];
        if( !entry || typeof entry !== 'object' || !entry.config ) continue;
        let configDir = path.dirname(path.resolve(entry.config));
        if( configDir === dir || configDir.startsWith(dir+path.sep) ) {
          return {project, entry};
        }
      }
    }

    return null;
  }

  /**
   * @method _getGlobalLocalDevRegistryKey
   * @description Find the global build config localDevRegistry host key matching a url
   *
   * @param {String} url git remote url
   * @returns {String|undefined} matching key
   */
  _getGlobalLocalDevRegistryKey(url) {
    let map = this.data.build?.localDevRegistry;
    if( !map || !url ) return undefined;
    return Object.keys(map).find(k => url.includes(k));
  }

  /**
   * @method getLocalDevRegistry
   * @description Resolve the local dev registry for a project.  Precedence:
   * cli override > project config > global host map > default.
   *
   * @param {Object} opts
   * @param {String} opts.name project name
   * @param {String} opts.dir local directory of the project
   * @param {String} opts.url git remote url of the project
   * @param {String} opts.cliRegistry command line override
   * @returns {Object} {registry, source}
   */
  getLocalDevRegistry(opts={}) {
    if( opts.cliRegistry ) {
      return {registry: opts.cliRegistry, source: 'cli'};
    }

    let proj = this.getProjectEntry(opts);
    if( proj?.entry?.localDevRegistry ) {
      return {registry: proj.entry.localDevRegistry, source: 'project:'+proj.project};
    }

    let key = this._getGlobalLocalDevRegistryKey(opts.url);
    if( key ) {
      return {registry: this.data.build.localDevRegistry[key], source: 'global:'+key};
    }

    return {registry: this.LOCAL_DEV_REGISTERY, source: 'default'};
  }

  /**
   * @method getPushLocalDev
   * @description Resolve if local dev builds should be pushed to the registry.
   * Precedence: project config > global pushLocalDev (requires global host map match).
   *
   * @param {Object} opts
   * @param {String} opts.name project name
   * @param {String} opts.dir local directory of the project
   * @param {String} opts.url git remote url of the project
   * @returns {Object} {push, source}
   */
  getPushLocalDev(opts={}) {
    let proj = this.getProjectEntry(opts);
    if( typeof proj?.entry?.pushLocal === 'boolean' ) {
      return {push: proj.entry.pushLocal, source: 'project:'+proj.project};
    }

    if( this.data.build?.pushLocalDev ) {
      let key = this._getGlobalLocalDevRegistryKey(opts.url);
      if( key ) {
        return {push: true, source: 'global:'+key};
      }
    }

    return {push: false, source: 'default'};
  }

  load(file) {
    if( !fs.existsSync(file) ) {
      return null;
    }
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  }

}

const inst = new Config();
export default inst;