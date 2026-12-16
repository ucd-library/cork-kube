import { Command, Option } from 'commander';
import generate from '../lib/generate-kubeconfig.js';
import rbac from '../lib/rbac.js';

const program = new Command();

program
  .command('generate')
  .description('create a role in the cluster and generate its kubeconfig file. Prompts for anything not provided')
  .argument('<env>', 'environment to create the role for')
  .argument('[role]', 'role name, ex: maintainer')
  .option('-c, --config <config>', 'path to config file')
  .option('-p, --project <project>', 'project name')
  .addOption(new Option('--preset <preset>', 'permissions to give the role').choices(Object.keys(rbac.PRESETS)))
  .option('--grant <grants>', `custom permissions, ex: workloads=write,secrets=none. Groups: ${Object.keys(rbac.GROUPS).join(', ')}. Levels: ${rbac.LEVELS.join(', ')}`)
  .option('--admin-kubeconfig <file>', 'kubeconfig file with cluster admin access, used to create the role')
  .option('--admin-context <context>', 'context to use from the admin kubeconfig file')
  .option('--rotate', 'replace the role token. Existing kubeconfig files for the role will stop working')
  .option('--no-upload', 'do not store the kubeconfig in Google Cloud Secret Manager')
  .option('-d, --dry-run', 'print the RBAC yaml without making any changes')
  .option('-y, --yes', 'skip confirmations, including the upload. Cluster admin roles always need to be confirmed')
  .action((env, role, opts) => generate.run(env, role, opts));

program
  .command('list')
  .description('list the roles for a project')
  .argument('[env]', 'only list roles for an environment')
  .option('-c, --config <config>', 'path to config file')
  .option('-p, --project <project>', 'project name')
  .addOption(new Option('-o, --output <format>', 'output format').choices(['json', 'yaml']).default('yaml'))
  .action((env, opts) => generate.list(env, opts));

program.parse(process.argv);
