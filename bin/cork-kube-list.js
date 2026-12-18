#!/usr/bin/env node

import { Command } from 'commander';
import path from 'path';
import config from '../lib/config.js';
import deploy from '../lib/deploy.js';
import registryVersions from '../lib/registry-versions.js';

const program = new Command();

/**
 * @function formatValue
 * @description Format a value, with the environments it is limited to.  ex: my-api (local-dev)
 *
 * @param {Object} item
 * @param {String} item.value
 * @param {Array<String>} item.environments empty if not limited to certain environments
 * @returns {String}
 */
function formatValue(item) {
  if( !item.environments.length ) return item.value;
  return `${item.value} (${item.environments.join(', ')})`;
}

program
  .command('groups')
  .description('list the service groups in a project config, and the services in each group')
  .option('-p, --project <project>', 'project name.  Defaults to the project in the current directory .cork-kube-config')
  .action(async (opts) => {
    config.init(null, opts);

    let groups = deploy.listGroups();
    if( !Object.keys(groups).length ) {
      console.log(`No groups defined in config: ${config.localFile}`);
      return;
    }

    for( let group in groups ) {
      console.log(group);
      groups[group].forEach(service => console.log(`  ${formatValue(service)}`));
    }
  });

program
  .command('services')
  .description('list all services in a project config')
  .option('-p, --project <project>', 'project name.  Defaults to the project in the current directory .cork-kube-config')
  .option('-v, --verbose', 'include the path, groups, templates and environments of each service')
  .action(async (opts) => {
    config.init(null, opts);

    let services = deploy.listServices();
    if( !services.length ) {
      console.log(`No services defined in config: ${config.localFile}`);
      return;
    }

    for( let service of services ) {
      console.log(service.name);
      if( !opts.verbose ) continue;

      console.log(`  path: ${path.relative(config.localDir, service.path) || '.'}`);
      if( service.groups.length ) {
        console.log(`  groups: ${service.groups.map(formatValue).join(', ')}`);
      }
      if( service.templates.length ) {
        console.log(`  templates: ${service.templates.map(formatValue).join(', ')}`);
      }
      if( service.environments.length ) {
        console.log(`  environments: ${service.environments.join(', ')}`);
      }
      if( service.ignore.length ) {
        console.log(`  ignored: ${service.ignore[0].environments.join(', ') || 'all environments'}`);
      }
    }
  });

program
  .command('versions')
  .description('list the registered versions of a project in the cork-build-registry.  Shows the newest 3 semver versions, then any non-semver versions')
  .argument('[project]', 'registry project name.  Defaults to the current directory git origin repo name')
  .option('-a, --all', 'show all semver versions')
  .option('-v, --verbose', 'include the dependency versions of each build')
  .action(async (project, opts) => {
    await registryVersions.run(project, opts);
  });

program.parse(process.argv);
