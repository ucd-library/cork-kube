#!/usr/bin/env node

import { Command } from 'commander';
import path from 'path';
import fs from 'fs';
import config from '../lib/config.js';
import networkPolicy from '../lib/network-policy.js';

const program = new Command();

program
  .command('ns-isolation')
  .description('write a default NetworkPolicy kustomize template that isolates all services to the project namespace, and add it as a service to the project config')
  .option('-c, --config <config>', 'path to config file')
  .option('-p, --project <project>', 'project name.  Defaults to the project in the current directory .cork-kube-config')
  .option('-d, --dir <dir>', 'output directory, relative to the project config directory', networkPolicy.NS_ISOLATION_DIR)
  .option('--no-ingress-nginx', 'do not allow ingress from the ingress-nginx namespace')
  .option('--ingress-nginx-namespace <namespace>', 'ingress-nginx namespace name', 'ingress-nginx')
  .option('--no-monitoring', 'do not allow ingress from the monitoring namespace (prometheus)')
  .option('--monitoring-namespace <namespace>', 'monitoring namespace name', 'monitoring')
  .option('--allow-ingress-from <namespaces...>', 'additional namespaces allowed to send ingress traffic')
  .option('--no-add-service', 'do not add the template as a service to the project config')
  .option('-f, --force', 'overwrite existing files')
  .action(async (opts) => {
    config.init(opts.config, opts);

    if( !config.data.local || !fs.existsSync(config.localFile) ) {
      console.error(`Config file does not exist: ${config.localFile}`);
      process.exit(1);
    }

    let result;
    try {
      result = networkPolicy.writeNsIsolation(opts);
    } catch(e) {
      console.error(e.message);
      process.exit(1);
    }

    for( let file of result.files ) {
      console.log(`Wrote ${path.relative(config.localDir, file)}`);
    }

    let serviceName = path.basename(result.dir);

    if( opts.addService ) {
      let {added, service} = networkPolicy.addService(result.dir);
      if( added ) {
        console.log(`Added service ${serviceName} (path: ${service.path}, group: ${service.group}) to ${config.localFile}`);
      } else {
        console.log(`Service ${serviceName} already exists in ${config.localFile}`);
      }
    } else {
      console.log(`\nAdd this service to the services array in ${config.localFile}:`);
      console.log(JSON.stringify(networkPolicy.getServiceEntry(result.dir), null, 2));
    }

    console.log(`\nDeploy with: cork-kube start <env> -s ${serviceName}`);
  });

program.parse(process.argv);
