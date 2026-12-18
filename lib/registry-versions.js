import registerRelease from './register-release.js';
import semver from './semver.js';
import path from 'path';

/**
 * @class RegistryVersions
 * @description List the versions of a project registered in the cork-build-registry
 */
class RegistryVersions {

  /**
   * @method run
   * @description Print the versions of a project registered in the local
   * cork-build-registry checkout.  Prompts for the checkout location if not set,
   * and always pulls the latest registry first.
   *
   * @param {String} [project] registry project name; detected from cwd git origin if omitted
   * @param {Object} [opts={}]
   * @param {Boolean} [opts.all] show all semver versions, not just the newest 3
   * @param {Boolean} [opts.verbose] show the dependency versions of each build
   * @returns {Promise<void>}
   */
  async run(project, opts={}) {
    let dir = await registerRelease.ensureRegistryDir();
    registerRelease.close();
    await registerRelease.pullRegistry(dir);

    project = await registerRelease.resolveProject(project);
    let found = registerRelease.findRegistryFile(dir, project);
    if( !found ) {
      registerRelease.exit(`Project "${project}" not found in ${path.join(dir, 'repositories')}.`);
    }

    let builds = found.data.builds || {};
    let versions = Object.keys(builds);
    if( !versions.length ) {
      console.log(`No versions registered for ${project}`);
      return;
    }

    let sorted = semver.sortVersions(versions, opts);
    for( let version of [...sorted.semver, ...sorted.other] ) {
      if( opts.verbose ) registerRelease.printBuild(version, builds[version], {indent: ''});
      else console.log(version);
    }

    if( sorted.hidden ) {
      console.log(`(${sorted.hidden} more, use --all)`);
    }
  }

}

const inst = new RegistryVersions();
export default inst;
