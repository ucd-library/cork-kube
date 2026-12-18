import config from './config.js';
import exec from './exec.js';
import semver from './semver.js';
import readline from 'readline';
import fs from 'fs';
import path from 'path';

class RegisterRelease {

  /**
   * @method ask
   * @description Prompt the user with a question via stdin.  Uses a single shared
   * readline interface for the run so sequential prompts do not conflict.
   *
   * @param {String} question text to display
   * @param {Object} [opts={}]
   * @param {String} [opts.default] value returned when the user enters nothing
   * @returns {Promise<String>} trimmed answer
   */
  async ask(question, opts={}) {
    if( !this.rl && !this.inputClosed ) {
      this.lines = [];
      this.waiting = null;
      this.rl = readline.createInterface({input: process.stdin, output: process.stdout});
      this.rl.on('line', line => {
        if( this.waiting ) {
          let resolve = this.waiting;
          this.waiting = null;
          resolve(line);
        } else {
          this.lines.push(line);
        }
      });
      this.rl.on('close', () => {
        this.inputClosed = true;
        if( this.waiting ) {
          console.error('\nInput closed. Aborted, no changes made.');
          process.exit(1);
        }
      });
    }

    process.stdout.write(question);
    let answer;
    if( this.lines.length ) {
      answer = this.lines.shift();
      if( !process.stdin.isTTY ) process.stdout.write(answer+'\n');
    } else if( this.inputClosed ) {
      console.error('\nInput closed. Aborted, no changes made.');
      process.exit(1);
    } else {
      answer = await new Promise(resolve => this.waiting = resolve);
      if( !process.stdin.isTTY ) process.stdout.write(answer+'\n');
    }

    answer = answer.trim();
    if( !answer && opts.default !== undefined ) {
      answer = opts.default;
    }
    return answer;
  }

  /**
   * @method confirm
   * @description Prompt the user with a yes/no question.  Defaults to no.
   *
   * @param {String} question text to display
   * @returns {Promise<Boolean>} true if the user answered y/yes
   */
  async confirm(question) {
    let answer = await this.ask(question, {default: 'n'});
    return ['y', 'yes'].includes(answer.toLowerCase());
  }

  /**
   * @method close
   * @description Close the shared readline interface if open.
   */
  close() {
    if( this.rl ) {
      this.waiting = null;
      this.rl.removeAllListeners('close');
      this.rl.close();
      this.rl = null;
    }
  }

  /**
   * @method exit
   * @description Print a message, close readline and exit the process.
   *
   * @param {String} message message to print
   * @param {Number} [code=1] process exit code
   */
  exit(message, code=1) {
    this.close();
    if( message ) {
      if( code === 0 ) console.log(message);
      else console.error(message);
    }
    process.exit(code);
  }

  /**
   * @method ensureRegistryDir
   * @description Make sure a local cork-build-registry checkout is configured.
   * If not, ask the user for the location and save it to the build config.
   *
   * @returns {Promise<String>} absolute path to the local registry checkout
   */
  async ensureRegistryDir() {
    config.init();
    let dir = config.data.build.dependenciesDir;

    if( !dir ) {
      console.log('No local cork-build-registry checkout is configured.');
      let answer = await this.ask('Path to local cork-build-registry checkout: ');
      if( !answer ) {
        this.exit('No path provided.');
      }
      dir = path.resolve(process.cwd(), answer.replace(/^~(?=$|\/)/, process.env.HOME));

      if( !fs.existsSync(path.join(dir, 'repositories')) ) {
        this.exit(`Not a cork-build-registry checkout (no repositories/ dir): ${dir}`);
      }

      console.log('Setting local registry dir: '+dir);
      config.data.build.dependenciesDir = dir;
      config.saveGlobal();
    } else if( !fs.existsSync(path.join(dir, 'repositories')) ) {
      this.exit(`Configured registry dir is not a cork-build-registry checkout: ${dir}\n`+
        'Fix with "cork-kube build set-config -r <dir>".');
    }

    return dir;
  }

  /**
   * @method syncRegistry
   * @description Verify the registry checkout is on main with a clean working
   * tree, then fast-forward pull.
   *
   * @param {String} dir local registry checkout
   * @returns {Promise<void>}
   */
  async syncRegistry(dir) {
    let branch, status;
    try {
      branch = (await exec(`git -C "${dir}" rev-parse --abbrev-ref HEAD`)).stdout.trim();
      status = (await exec(`git -C "${dir}" status --porcelain`)).stdout.trim();
    } catch(e) {
      this.exit(`Failed to read git state of ${dir}: ${e.stderr || e.message}`);
    }

    if( branch !== 'main' ) {
      this.exit(`Registry checkout ${dir} is on branch "${branch}", expected "main".`);
    }
    if( status ) {
      this.exit(`Registry checkout ${dir} has uncommitted changes:\n${status}\nCommit or discard them first.`);
    }

    console.log(`Pulling latest cork-build-registry in ${dir}`);
    try {
      await exec(`git -C "${dir}" pull --ff-only`);
    } catch(e) {
      this.exit(`git pull failed in ${dir}: ${e.stderr || e.message}`);
    }
  }

  /**
   * @method pullRegistry
   * @description Quietly fast-forward pull the registry checkout.  Exits on failure.
   * Unlike syncRegistry, does not require the main branch or a clean working tree.
   *
   * @param {String} dir local registry checkout
   * @returns {Promise<void>}
   */
  async pullRegistry(dir) {
    try {
      await exec(`git -C "${dir}" pull --ff-only`);
    } catch(e) {
      let stderr = (e.stderr || '').trim();
      this.exit(`git pull failed in ${dir}`+(stderr ? `:\n${stderr}` : ''));
    }
  }

  /**
   * @method resolveProject
   * @description Determine the registry project name.  Uses the provided name,
   * otherwise the last path part of the cwd's git origin url (minus .git),
   * falling back to the git top level directory name.
   *
   * @param {String} [project] explicit project name
   * @returns {Promise<String>} project name
   */
  async resolveProject(project) {
    if( project ) return project;

    try {
      let url = (await exec('git remote get-url origin')).stdout.trim();
      let name = url.replace(/\/+$/, '').split(/[/:]/).pop().replace(/\.git$/, '');
      if( name ) return name;
    } catch(e) {}

    try {
      let top = (await exec('git rev-parse --show-toplevel')).stdout.trim();
      if( top ) return path.basename(top);
    } catch(e) {}

    this.exit('Could not detect project from the current directory. Pass --project <name>.');
  }

  /**
   * @method findRegistryFile
   * @description Find the repositories/*.json file whose repository url matches
   * the project name.
   *
   * @param {String} dir local registry checkout
   * @param {String} project project name
   * @returns {Object|null} {file, data} or null if not found
   */
  findRegistryFile(dir, project) {
    let repoDir = path.join(dir, 'repositories');
    let files = fs.readdirSync(repoDir).filter(f => f.match(/\.json$/));

    for( let f of files ) {
      let file = path.join(repoDir, f);
      let data;
      try {
        data = JSON.parse(fs.readFileSync(file, 'utf-8'));
      } catch(e) {
        console.warn(`Skipping unparsable registry file ${file}: ${e.message}`);
        continue;
      }
      let name = (data.repository || '').split('/').pop().replace(/\.git$/, '');
      if( name === project ) {
        return {file, data};
      }
    }
    return null;
  }

  /**
   * @method printBuild
   * @description Print a single build entry.
   *
   * @param {String} version build version
   * @param {Object} deps dependency name to version map
   * @param {Object} [opts={}]
   * @param {String} [opts.indent='  '] indent prefix
   */
  printBuild(version, deps, opts={}) {
    let indent = opts.indent ?? '  ';
    console.log(`${indent}${version}`);
    let names = Object.keys(deps || {});
    if( !names.length ) {
      console.log(`${indent}  (no dependencies)`);
      return;
    }
    for( let name of names ) {
      console.log(`${indent}  ${name}: ${deps[name]}`);
    }
  }

  /**
   * @method run
   * @description Interactively register a new release build in the
   * cork-build-registry, then commit and push the change.
   *
   * @param {String} version new release version
   * @param {Object} [opts={}]
   * @param {String} [opts.project] registry project name; detected from cwd if omitted
   * @param {Boolean} [opts.dryRun] print the result without writing or committing
   * @returns {Promise<void>}
   */
  async run(version, opts={}) {
    let dir = await this.ensureRegistryDir();
    await this.syncRegistry(dir);

    let project = await this.resolveProject(opts.project);
    let found = this.findRegistryFile(dir, project);
    if( !found ) {
      this.exit(`Project "${project}" not found in ${path.join(dir, 'repositories')}.`);
    }
    let {file, data} = found;
    data.builds = data.builds || {};
    data.dependencies = data.dependencies || {};

    if( data.builds[version] ) {
      this.exit(`Version ${version} already registered for ${project} in ${file}`);
    }

    console.log(`\nProject : ${project}`);
    console.log(`File    : ${file}`);

    let versions = Object.keys(data.builds);
    let sorted = semver.sortVersions(versions);
    if( versions.length ) {
      console.log('\nRecent builds:');
      for( let v of [...sorted.semver, ...sorted.other] ) {
        this.printBuild(v, data.builds[v]);
      }
    } else {
      console.log('\nNo existing builds.');
    }
    console.log('');

    // start from the most recent semver release, falling back to the first numbered one
    let baseVersion = sorted.semver[0] || versions.find(v => /^\d/.test(v));
    let entry = baseVersion ? {...data.builds[baseVersion]} : {};
    if( baseVersion ) {
      console.log(`Starting from dependencies of ${baseVersion}\n`);
    }

    // review existing dependencies
    for( let name of Object.keys(entry) ) {
      while( true ) {
        let action = (await this.ask(
          `${name} (${entry[name]}): [k]eep / [u]pdate / [r]emove [k] `, {default: 'k'}
        )).toLowerCase();

        if( action === 'k' || action === 'keep' ) break;
        if( action === 'r' || action === 'remove' ) {
          delete entry[name];
          break;
        }
        if( action === 'u' || action === 'update' ) {
          let v = await this.ask(`  new version for ${name}: `);
          if( !v ) {
            console.log('  version required');
            continue;
          }
          entry[name] = v;
          break;
        }
        console.log('  please enter k, u or r');
      }
    }

    // add new dependencies
    let newDependencies = {};
    while( await this.confirm('Add a dependency? [y/N] ') ) {
      let name = await this.ask('  name: ');
      if( !name ) {
        console.log('  name required');
        continue;
      }
      if( entry[name] ) {
        console.log(`  ${name} is already in this build (${entry[name]})`);
        continue;
      }

      let url = data.dependencies[name] || newDependencies[name];
      if( url ) {
        console.log(`  repo url: ${url}`);
      } else {
        url = await this.ask('  repo url: ');
        if( !url ) {
          console.log('  repo url required');
          continue;
        }
        newDependencies[name] = url;
      }

      let v = '';
      while( !v ) {
        v = await this.ask('  version: ');
        if( !v ) console.log('  version required');
      }
      entry[name] = v;
    }

    // summary
    console.log('\nSummary');
    console.log(`  Project : ${project}`);
    console.log(`  File    : ${file}`);
    console.log('  New build:');
    this.printBuild(version, entry, {indent: '    '});
    if( Object.keys(newDependencies).length ) {
      console.log('  New top-level dependencies:');
      for( let name in newDependencies ) {
        console.log(`    ${name}: ${newDependencies[name]}`);
      }
    }
    console.log('');

    if( opts.dryRun ) {
      this.exit('[dry-run] No changes written.', 0);
    }

    if( !(await this.confirm('Look correct? [y/N] ')) ) {
      this.exit('Aborted. No changes made.', 0);
    }
    this.close();

    // write file with the new build first
    let dependencies = {...data.dependencies, ...newDependencies};
    let builds = {[version]: entry, ...data.builds};
    delete data.dependencies;
    delete data.builds;
    let out = {...data};
    if( Object.keys(dependencies).length ) {
      out.dependencies = dependencies;
    }
    out.builds = builds;
    fs.writeFileSync(file, JSON.stringify(out, null, 2)+'\n');
    console.log(`Updated ${file}\n`);

    // commit and push
    let steps = [
      ['git add', `git -C "${dir}" add --all`],
      ['git commit', `git -C "${dir}" commit -m "${project} ${version}"`],
      ['git push', `git -C "${dir}" push`]
    ];
    for( let [label, cmd] of steps ) {
      try {
        await exec(cmd, null, {output: 'realtime'});
      } catch(e) {
        console.error(`\n${label} failed: ${e.stderr || e.message}`);
        console.error(`The registry checkout at ${dir} may contain an uncommitted or unpushed change. Resolve it manually.`);
        process.exit(1);
      }
    }

    console.log(`\nRegistered ${project} ${version} in cork-build-registry`);
  }
}

const inst = new RegisterRelease();
export default inst;
