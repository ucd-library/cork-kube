import { Command } from 'commander';
import init from '../lib/init-env.js';
import deploy from '../lib/deploy.js';


const program = new Command();

program
  .command('deploy')
  .description('Create or update secrets from Google Cloud Secret Manager.  Secrets are not deleted first unless --redeploy is set')
  .argument('<env>', 'environment to to deploy')
  .option('-c, --config <config>', 'path to config file')
  .option('-p, --project <project>', 'project name')
  .option('-s, --secret <name>', 'only deploy a specific secret')
  .option('-r, --redeploy', 'delete the secret before creating it.  Required when a secret type changes, ex: generic to tls')
  .option('--ignore-secret-errors', 'report secret deploy failures as warnings and exit 0')
  .option('--role <role>', 'kubeconfig role to use.  Defaults to the first configured role')
  .option('--use-env-kubeconfig', 'use KUBECONFIG environment variable value for --kubeconfig flag')
  .option('--context <context>', 'override kubectl context name')
  .action(async (env, opts) => {
    env = await init(env, opts);

    await deploy.secrets({
      secret: opts.secret,
      redeploy: opts.redeploy,
      ignoreSecretErrors: opts.ignoreSecretErrors
    });
  });

program
  .command('prune')
  .description('Show secrets in the project namespace that are not in the project config and delete them after confirmation.  Protected secrets are never deleted')
  .argument('<env>', 'environment to prune')
  .option('-c, --config <config>', 'path to config file')
  .option('-p, --project <project>', 'project name')
  .option('-y, --yes', 'do not prompt for confirmation')
  .option('--dry-run', 'only show the secrets, do not delete')
  .option('--include-unmanaged', 'allow secrets without the cork-kube managed-by label to be pruned.  All other protections still apply')
  .option('--role <role>', 'kubeconfig role to use.  Defaults to the first configured role')
  .option('--use-env-kubeconfig', 'use KUBECONFIG environment variable value for --kubeconfig flag')
  .option('--context <context>', 'override kubectl context name')
  .action(async (env, opts) => {
    env = await init(env, opts);
    await deploy.prune(opts);
  });

program
  .command('list')
  .description('List the secrets defined for an environment and their state in the cluster.  Secret values are never shown')
  .argument('<env>', 'environment to list')
  .option('-c, --config <config>', 'path to config file')
  .option('-p, --project <project>', 'project name')
  .option('-v, --verbose', 'show each key and the gcsm secret it comes from, and keys that differ from the config')
  .option('--all', 'also show secrets in the project namespace that are not in the config')
  .option('--role <role>', 'kubeconfig role to use.  Defaults to the first configured role')
  .option('--use-env-kubeconfig', 'use KUBECONFIG environment variable value for --kubeconfig flag')
  .option('--context <context>', 'override kubectl context name')
  .action(async (env, opts) => {
    env = await init(env, opts);
    await deploy.listSecrets(opts);
  });

program.parse(process.argv);
