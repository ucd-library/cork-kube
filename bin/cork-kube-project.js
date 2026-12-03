#!/usr/bin/env node

import { Command, Option } from 'commander';
import config from '../lib/config.js';
import path from 'path';
import fs from 'fs';
import yaml from 'js-yaml';
import os from 'os';
import buildDependencies from '../lib/build-dependencies.js';

const program = new Command();

program
  .command('set')
  .option('-p, --project <project>', 'Project to set email account for')
  .option('-e, --email <email>', 'User account to use for project')
  .option('-c, --config <config>', 'path to project config file')
  .option('-k, --kubeconfig-file <kubeconfigFile>', 'path to kubeconfig file for a project environment. Use [environment]:[path] to set a kubeconfig file for a environment.  Ex: microk8s:~/.kube/microk8s-config')
  .option('-r, --local-dev-registry <registry>', 'local dev docker registry to use for this project builds and __LOCAL_DEV_REGISTRY.  Use "none" to remove')
  .option('-l, --push-local <enable>', 'push local dev builds for this project to the registry: true, false or none to remove')
  .action(async (opts) => {
    let project = '';

    config.init();
    config.data.global = config.data.global || {};

    if( opts.config ) {
      if( !path.isAbsolute(opts.config) ) {
        opts.config = path.resolve(process.cwd(), opts.config);
      }
      if( fs.existsSync(opts.config) && fs.lstatSync(opts.config).isDirectory() ) {
        opts.config = path.join(opts.config, '.cork-kube-config');
      }
      if( !fs.existsSync(opts.config) ) {
        console.error(`Config file does not exist: ${opts.config}`);
        process.exit(1);
      }

      project = JSON.parse(fs.readFileSync(opts.config, 'utf-8')).project;
      if( !project ) {
        console.error(`Project name not found in config: ${opts.config}`);
        process.exit(1);
      }

      config.data.global[project] = config.data.global[project] || {};
      config.data.global[project].config = opts.config;
      console.log(`setting project config for ${project} to ${opts.config}`);
    }

    if( opts.email ) {
      if( !project && !opts.project ) {
        console.error(`Project name not provided`);
        process.exit(1);
      }
      if( !project ) project = opts.project;

      config.data.global[project] = config.data.global[project] || {};
      config.data.global[project].account = opts.email;
      console.log(`setting user account for ${project} to ${opts.email}`);
    }

    if( opts.kubeconfigFile ) {
      if( !project && !opts.project ) {
        console.error(`Project name not provided`);
        process.exit(1);
      }
      if( !project ) project = opts.project;

      let parts = opts.kubeconfigFile.split(':');
      if( parts.length < 2 ) {
        console.error(`Invalid kubeconfig file format.  Use [environment]:[path]`);
        process.exit(1);
      }

      let environment = parts[0];
      let kubeconfigFile = parts[1];
      if( kubeconfigFile.match(/^~/) ) {
        kubeconfigFile = path.join(os.homedir(), kubeconfigFile.replace(/^~/, ''));
      }
      if( !path.isAbsolute(kubeconfigFile) ) {
        kubeconfigFile = path.resolve(process.cwd(), kubeconfigFile);
      }
      if( !fs.existsSync(kubeconfigFile) ) {
        console.error(`Kubeconfig file does not exist: ${kubeconfigFile}`);
        process.exit(1);
      }

      config.data.global[project] = config.data.global[project] || {};
      if( !config.data.global[project].env ) {
        config.data.global[project].env = {};
      }
      if( !config.data.global[project].env[environment] ) {
        config.data.global[project].env[environment] = {};
      }
      config.data.global[project].env[environment].kubeconfigFile = kubeconfigFile;
      console.log(`setting kubeconfig file location for ${project} environment ${environment} to ${kubeconfigFile}`);
    }

    if( opts.localDevRegistry ) {
      if( !project && !opts.project ) {
        console.error(`Project name not provided`);
        process.exit(1);
      }
      if( !project ) project = opts.project;

      config.data.global[project] = config.data.global[project] || {};
      if( opts.localDevRegistry === 'none' ) {
        delete config.data.global[project].localDevRegistry;
        console.log(`removing local dev registry for ${project}`);
      } else {
        config.data.global[project].localDevRegistry = opts.localDevRegistry;
        console.log(`setting local dev registry for ${project} to ${opts.localDevRegistry}`);
      }
    }

    if( opts.pushLocal ) {
      if( !project && !opts.project ) {
        console.error(`Project name not provided`);
        process.exit(1);
      }
      if( !project ) project = opts.project;

      if( !['true', 'false', 'none'].includes(opts.pushLocal) ) {
        console.error(`Invalid push local value: ${opts.pushLocal}.  Use true, false or none`);
        process.exit(1);
      }

      config.data.global[project] = config.data.global[project] || {};
      if( opts.pushLocal === 'none' ) {
        delete config.data.global[project].pushLocal;
        console.log(`removing push local setting for ${project}`);
      } else {
        config.data.global[project].pushLocal = opts.pushLocal === 'true';
        console.log(`setting push local for ${project} to ${opts.pushLocal}`);
      }
    }

    config.saveGlobal();
  });

program
  .command('list')
  .addOption(new Option('-o, --output <format>', 'output format').choices(['json', 'yaml']).default('yaml'))
  .action(async (opts) => {
    config.init();
    if( opts.output == 'json' ) {
      console.log(JSON.stringify(config.data.global, null, 2));
      return;
    }
    console.log(yaml.dump(config.data.global));
  });

program
  .command('show')
  .description('show a projects config, including the effective local dev registry and push local settings')
  .option('-p, --project <project>', 'project name.  Defaults to the project in the current directory .cork-kube-config')
  .addOption(new Option('-o, --output <format>', 'output format').choices(['json', 'yaml']).default('yaml'))
  .action(async (opts) => {
    config.init();
    let project = opts.project || config.data.local?.project;
    if( !project ) {
      console.error(`Project name not provided and no .cork-kube-config found in current directory`);
      process.exit(1);
    }

    let entry = config.data.global?.[project];
    if( !entry ) {
      console.error(`Project ${project} not found in global config. Options: ${Object.keys(config.data.global || {}).join(', ')}`);
      process.exit(1);
    }

    let dir = entry.config ? path.dirname(entry.config) : null;
    let lookup = {name: project, dir};
    if( dir ) {
      try {
        let gitInfo = await buildDependencies.gitInfo(dir);
        lookup.url = gitInfo.httpRemote;
      } catch(e) {}
    }

    let registry = config.getLocalDevRegistry(lookup);
    let push = config.getPushLocalDev(lookup);

    let output = {
      [project]: Object.assign({}, entry, {
        effective : {
          localDevRegistry: registry.registry,
          localDevRegistrySource: registry.source,
          pushLocal: push.push,
          pushLocalSource: push.source
        }
      })
    };

    if( opts.output == 'json' ) {
      console.log(JSON.stringify(output, null, 2));
      return;
    }
    console.log(yaml.dump(output));
  });

program.parse(process.argv);