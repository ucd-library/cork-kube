import path from 'path';
import fs from 'fs';
import yaml from 'js-yaml';
import config from './config.js';

/**
 * @class NetworkPolicy
 * @description Helpers for generating Kubernetes NetworkPolicy kustomize templates
 * in a project deployment directory.
 */
class NetworkPolicy {

  constructor() {
    this.NS_ISOLATION_NAME = 'default-ns-isolation';
    this.NS_ISOLATION_DIR = path.join('networking', this.NS_ISOLATION_NAME);
    this.SERVICE_GROUP = 'networking';
    this.PRIVATE_CIDRS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
  }

  /**
   * @method namespaceSelector
   * @description Create a NetworkPolicy peer that selects all pods in a namespace
   *
   * @param {String} namespace namespace name
   * @returns {Object} NetworkPolicy peer
   */
  namespaceSelector(namespace) {
    return {
      namespaceSelector: {
        matchLabels: {'kubernetes.io/metadata.name': namespace}
      }
    };
  }

  /**
   * @method createNsIsolationPolicy
   * @description Create a NetworkPolicy that limits all pods in the namespace to:
   *  - ingress from the same namespace, the ingress-nginx namespace (unless disabled),
   *    the monitoring namespace (unless disabled) and any additional allowed namespaces
   *  - egress to the same namespace, kube-dns and the public internet (private IP
   *    ranges, ie other namespaces, are blocked)
   *
   * @param {Object} opts
   * @param {Boolean} opts.ingressNginx allow ingress from the ingress-nginx namespace. Default true
   * @param {String} opts.ingressNginxNamespace ingress-nginx namespace name. Default ingress-nginx
   * @param {Boolean} opts.monitoring allow ingress from the monitoring namespace, ie prometheus. Default true
   * @param {String} opts.monitoringNamespace monitoring namespace name. Default monitoring
   * @param {Array<String>} opts.allowIngressFrom additional namespaces allowed to send ingress traffic
   * @returns {Object} NetworkPolicy
   */
  createNsIsolationPolicy(opts={}) {
    let from = [{podSelector: {}}];

    if( opts.ingressNginx !== false ) {
      from.push(this.namespaceSelector(opts.ingressNginxNamespace || 'ingress-nginx'));
    }
    if( opts.monitoring !== false ) {
      from.push(this.namespaceSelector(opts.monitoringNamespace || 'monitoring'));
    }
    for( let ns of (opts.allowIngressFrom || []) ) {
      from.push(this.namespaceSelector(ns));
    }

    return {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: {
        name: this.NS_ISOLATION_NAME
      },
      spec: {
        podSelector: {},
        policyTypes: ['Ingress', 'Egress'],
        ingress: [{from}],
        egress: [
          // same namespace
          {to: [{podSelector: {}}]},
          // cluster dns
          {
            to: [{
              namespaceSelector: {
                matchLabels: {'kubernetes.io/metadata.name': 'kube-system'}
              },
              podSelector: {
                matchLabels: {'k8s-app': 'kube-dns'}
              }
            }],
            ports: [
              {protocol: 'UDP', port: 53},
              {protocol: 'TCP', port: 53}
            ]
          },
          // public internet, block private ranges (other namespaces)
          {
            to: [{
              ipBlock: {
                cidr: '0.0.0.0/0',
                except: this.PRIVATE_CIDRS
              }
            }]
          }
        ]
      }
    };
  }

  /**
   * @method writeNsIsolation
   * @description Write the namespace isolation kustomize template (kustomization.yaml
   * and networkpolicy.yaml) to a directory.  Relative directories are resolved against
   * the project config directory.  config.init() must be called first.
   *
   * @param {Object} opts
   * @param {String} opts.dir output directory. Default networking/default-ns-isolation
   * @param {Boolean} opts.force overwrite existing files
   * @returns {Object} {dir, files} absolute directory and list of written file paths
   */
  writeNsIsolation(opts={}) {
    let dir = opts.dir || this.NS_ISOLATION_DIR;
    if( !path.isAbsolute(dir) ) {
      dir = path.resolve(config.localDir, dir);
    }

    let files = {
      'kustomization.yaml' : {
        apiVersion: 'kustomize.config.k8s.io/v1beta1',
        kind: 'Kustomization',
        resources: ['networkpolicy.yaml']
      },
      'networkpolicy.yaml' : this.createNsIsolationPolicy(opts)
    };

    let existing = Object.keys(files)
      .map(f => path.join(dir, f))
      .filter(f => fs.existsSync(f));
    if( existing.length && !opts.force ) {
      throw new Error(`Files already exist: ${existing.join(', ')}.  Use -f to overwrite.`);
    }

    fs.mkdirSync(dir, {recursive: true});

    let written = [];
    for( let name in files ) {
      let file = path.join(dir, name);
      fs.writeFileSync(file, yaml.dump(files[name]));
      written.push(file);
    }

    return {dir, files: written};
  }

  /**
   * @method getServiceEntry
   * @description Get the .cork-kube-config service entry for a template directory
   *
   * @param {String} dir absolute path to the template directory
   * @returns {Object} service entry with a path relative to the project config
   */
  getServiceEntry(dir) {
    let relPath = path.relative(config.localDir, dir);
    if( !relPath.startsWith('.') ) relPath = './'+relPath;
    return {path: relPath, group: this.SERVICE_GROUP};
  }

  /**
   * @method addService
   * @description Add a template directory as a service to the project .cork-kube-config.
   * The raw config file is re-read, as config.data.local has resolved paths.
   *
   * @param {String} dir absolute path to the template directory
   * @returns {Object} {added, service} added is false if the service already existed
   */
  addService(dir) {
    let data = JSON.parse(fs.readFileSync(config.localFile, 'utf-8'));
    let service = this.getServiceEntry(dir);

    if( !data.services ) data.services = [];

    let exists = data.services.some(s => s.path &&
      path.resolve(config.localDir, s.path) === dir);
    if( exists ) {
      return {added: false, service};
    }

    data.services.push(service);
    fs.writeFileSync(config.localFile, JSON.stringify(data, null, 2)+'\n');
    return {added: true, service};
  }

}

const inst = new NetworkPolicy();
export default inst;
