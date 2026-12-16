import exec from './exec.js';

class Gcloud {
  constructor() {
    this.configGroup = 'core';
  }

  async getConfigurations() {
    let {stdout} = await exec(`gcloud config configurations list --format=json`);
    return JSON.parse(stdout);
  }

  setGkeContext(config) {
    if( !config.cluster ) {
      throw new Error('Cluster name is required');
    }
    if( !config.configuration ) {
      throw new Error('Configuration name is required');
    }
    return exec(`gcloud container clusters get-credentials ${config.cluster} \
      --configuration=${config.configuration}`);
  }

  activateServiceAccount(config) {
    return exec(`gcloud auth activate-service-account \
      --key-file=${config.keyFile} --configuration=${config.configuration}`);
  }

  createConfiguration(config) {
    return exec(`gcloud config configurations create ${config.configuration}`);
  }

  activateConfiguration(config) {
    return exec(`gcloud config configurations activate ${config}`);
  }

  setConfigurationProperty(config, key, value) {
    return exec(`gcloud config set ${key} ${value} --configuration=${config}`);
  }

  async getConfig() {
    let {stdout} = await exec(`gcloud config list --format=json`);
    return JSON.parse(stdout)[this.configGroup];
  }

  // async setProject(project) {
  //   await exec(`gcloud config set project ${project}`);
  // }

  async getSecret(name, config={}) {
    if( !config.configuration && !config.project ) {
      throw new Error('Configuration name or project is required');
    }
    let configuration = config.configuration ? '--configuration='+config.configuration : '';
    let project = config.project ? '--project='+config.project : '';
    let version = config.version ? config.version : 'latest';

    let {stdout} = await exec(`gcloud ${configuration} ${project} secrets versions access ${version} \
      --secret=${name}`);
    return stdout.trim();
  }

  /**
   * @method setSecret
   * @description Add a new version to a secret, creating the secret if it does not exist.
   *
   * @param {String} name secret name
   * @param {String} value secret value
   * @param {Object} config
   * @param {String} config.project google cloud project
   * @param {String} config.account google account to use, optional
   * @returns {Promise<Boolean>} true if the secret was created
   */
  async setSecret(name, value, config={}) {
    if( !config.project ) {
      throw new Error('Project is required');
    }
    let flags = `--project=${config.project}`;
    if( config.account ) flags += ` --account=${config.account}`;

    let created = false;
    try {
      await exec(`gcloud secrets describe ${name} ${flags}`);
    } catch(e) {
      if( !(e.stderr || '').includes('NOT_FOUND') ) throw e;
      await exec(`gcloud secrets create ${name} ${flags} --replication-policy=automatic`);
      created = true;
    }

    // use stdin so the value is never in the process list
    await exec(`gcloud secrets versions add ${name} ${flags} --data-file=-`, {}, {input: value});
    return created;
  }
}

const inst = new Gcloud();
export default inst;