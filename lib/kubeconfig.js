import fs from 'fs';
import os from 'os';
import path from 'path';
import yaml from 'js-yaml';
import colors from 'colors';
import gcloud from './gcloud.js';

/**
 * @class Kubeconfig
 * @description Finds, fetches and writes the kubeconfig files for the roles of a
 * project environment.  Role files are stored at ~/.kube/{project}-{env}-{role}.yaml
 */
class Kubeconfig {

  constructor() {
    this.DIR = path.join(os.homedir(), '.kube');
    // files following the older, single kubeconfig per environment, naming
    this.LEGACY_ROLE = 'microk8s-config';
    this.ROLE_REGEX = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
  }

  /**
   * @method getRoleFile
   * @description Get the path of the kubeconfig file for a role
   *
   * @param {String} role role name
   * @param {Object} opts
   * @param {String} opts.project project name
   * @param {String} opts.env environment name
   * @returns {String} absolute path
   */
  getRoleFile(role, opts={}) {
    return path.join(this.DIR, `${opts.project}-${opts.env}-${role}.yaml`);
  }

  /**
   * @method getSecretName
   * @description Get the default Google Cloud secret name for a role
   *
   * @param {String} role role name
   * @param {Object} opts
   * @param {String} opts.project project name
   * @param {String} opts.env environment name
   * @returns {String}
   */
  getSecretName(role, opts={}) {
    return `kubeconfig-${opts.project}-${opts.env}-${role}`;
  }

  /**
   * @method getRoleError
   * @description Check a role name is usable for an environment.  The role can not make
   * the file name ambiguous with another environment, ex: env=prod role=libk8s-admin
   * when there is also a prod-libk8s environment.
   *
   * @param {String} role role name
   * @param {Object} opts
   * @param {String} opts.env environment name
   * @param {Array<String>} opts.environments all environment names in the project
   * @returns {String|null} error message or null if valid
   */
  getRoleError(role, opts={}) {
    if( !this.ROLE_REGEX.test(role) ) {
      return `Invalid role name: ${role}. Use lowercase letters, numbers and dashes`;
    }
    if( role === this.LEGACY_ROLE ) {
      return `Role name ${role} is reserved`;
    }
    let conflict = (opts.environments || [])
      .find(e => e !== opts.env && e.startsWith(opts.env+'-') && `${opts.env}-${role}`.startsWith(e+'-'));
    if( conflict ) {
      return `Role name ${role} conflicts with environment ${conflict}`;
    }
    return null;
  }

  /**
   * @method findLocalRoles
   * @description Find the roles with a local kubeconfig file, sorted by name
   *
   * @param {Object} opts
   * @param {String} opts.project project name
   * @param {String} opts.env environment name
   * @param {Array<String>} opts.environments all environment names in the project
   * @returns {Array<String>} role names
   */
  findLocalRoles(opts={}) {
    if( !fs.existsSync(this.DIR) ) return [];
    let prefix = `${opts.project}-${opts.env}-`;

    return fs.readdirSync(this.DIR)
      .filter(f => f.startsWith(prefix) && f.endsWith('.yaml'))
      .map(f => f.slice(prefix.length, -'.yaml'.length))
      .filter(role => !this.getRoleError(role, opts))
      .sort();
  }

  /**
   * @method select
   * @description Select the role kubeconfig to use for an environment.
   *
   * @param {Object} kubeconfig kubeconfig section of the environment config
   * @param {Object} opts
   * @param {String} opts.project project name
   * @param {String} opts.env environment name
   * @param {Array<String>} opts.environments all environment names in the project
   * @param {String} opts.role requested role, optional
   * @returns {Object|null} {role, file, secret, context, reason}, or null when the environment
   * does not use roles.  Has an error property if the requested role is not available.
   */
  select(kubeconfig={}, opts={}) {
    let roles = kubeconfig.roles || {};
    let configured = Object.keys(roles);

    let selected = (role, reason) => ({
      role, reason,
      file : this.getRoleFile(role, opts),
      secret : roles[role]?.secret,
      context : roles[role]?.context
    });
    let isLocal = role => fs.existsSync(this.getRoleFile(role, opts));

    let invalid = (opts.role ? [opts.role, ...configured] : configured)
      .map(role => this.getRoleError(role, opts))
      .find(error => error);
    if( invalid ) return {error: invalid};

    if( opts.role ) {
      if( !isLocal(opts.role) && !roles[opts.role]?.secret ) {
        let options = [...new Set([...configured, ...this.findLocalRoles(opts)])];
        return {
          error : `No kubeconfig found for role ${opts.role}: ${this.getRoleFile(opts.role, opts)} does not exist `+
            `and no secret is configured. Available roles: ${options.join(', ') || '(none)'}`
        };
      }
      return selected(opts.role, 'requested');
    }

    if( configured.length ) {
      let local = configured.find(isLocal);
      if( local ) return selected(local, 'first configured role found locally');
      return selected(configured[0], 'first configured role');
    }

    // explicit file always wins over files that happen to match by name
    if( kubeconfig.file ) return null;

    let local = this.findLocalRoles(opts);
    if( local.length ) return selected(local[0], 'first local file found, no roles configured');

    return null;
  }

  /**
   * @method fetch
   * @description Fetch a kubeconfig from Google Cloud Secret Manager and write it to disk.
   * Exits the process on failure.
   *
   * @param {String} secret secret name
   * @param {String} file path to write
   * @param {Object} corkKubeConfig environment config, used for the gcloud project
   * @returns {Promise<void>}
   */
  async fetch(secret, file, corkKubeConfig) {
    console.log(` - Fetching kubeconfig file from secret: ${colors.green(secret)}`);
    let contents;
    try {
      contents = await gcloud.getSecret(secret, corkKubeConfig);
    } catch(e) {
      console.error(`Unable to fetch secret ${secret} from project ${corkKubeConfig.project}:\n${e.stderr || e.message}`);
      process.exit(1);
    }
    this.write(file, contents);
  }

  /**
   * @method write
   * @description Write a kubeconfig file only readable by the current user
   *
   * @param {String} file path to write
   * @param {String|Object} contents kubeconfig yaml string or object
   */
  write(file, contents) {
    if( typeof contents === 'object' ) {
      contents = yaml.dump(contents);
    }
    fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    // mode is only used when creating, so lock down an existing file before writing to it
    if( fs.existsSync(file) ) fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, contents, {mode: 0o600});
  }

  /**
   * @method read
   * @description Read a kubeconfig file
   *
   * @param {String} file path to file
   * @returns {Object|null} parsed kubeconfig or null if the file is not a kubeconfig
   */
  read(file) {
    try {
      let contents = yaml.load(fs.readFileSync(file, 'utf8'));
      return Array.isArray(contents?.contexts) ? contents : null;
    } catch(e) {
      return null;
    }
  }

  /**
   * @method getDefaultContext
   * @description Get the context to use from a kubeconfig file; the only context in the
   * file or the files current context.
   *
   * @param {String} file path to kubeconfig file
   * @returns {String|null} context name
   */
  getDefaultContext(file) {
    let contents = this.read(file);
    if( !contents ) return null;
    if( contents.contexts.length === 1 ) return contents.contexts[0].name;
    return contents['current-context'] || null;
  }

}

const inst = new Kubeconfig();
export default inst;
