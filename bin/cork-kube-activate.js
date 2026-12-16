import { Command } from 'commander';
import init from '../lib/init-env.js';

const program = new Command();

program
  .description('Activate gcloud and kubectl configurations for a project environment')
  .argument('<env>', 'environment to activate')
  .argument('[role]', 'kubeconfig role to use, ex: maintainer.  Defaults to the first configured role')
  .option('-c, --config <config>', 'path to config file')
  .option('-p, --project <project>', 'project name')
  .option('--use-env-kubeconfig', 'use KUBECONFIG environment variable value for --kubeconfig flag')
  .option('--context <context>', 'override kubectl context name')
  .option('--refresh', 'fetch the kubeconfig from Google Cloud again, even if it exists locally')
  .action((env, role, opts) => init(env, {...opts, role}, true));

program.parse(process.argv);