const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/;
const DEFAULT_LIMIT = 3;

/**
 * @class Semver
 * @description Parse and sort semver version strings, as used in the cork-build-registry
 */
class Semver {

  /**
   * @method parseSemver
   * @description Parse a version string as semver.  A leading 'v' is allowed.
   *
   * @param {String} version version string
   * @returns {Object|null} {major, minor, patch, prerelease} or null if not semver
   */
  parseSemver(version) {
    let m = version.match(SEMVER);
    if( !m ) return null;
    return {
      major: parseInt(m[1]),
      minor: parseInt(m[2]),
      patch: parseInt(m[3]),
      prerelease: m[4] ? m[4].split('.') : []
    };
  }

  /**
   * @method compareSemver
   * @description Compare two parsed semver objects, newest first.  Pre-releases
   * sort below their release.  Pre-release identifiers are compared per the
   * semver spec: numeric parts numerically, numeric parts below alphanumeric.
   *
   * @param {Object} a parsed semver from parseSemver
   * @param {Object} b parsed semver from parseSemver
   * @returns {Number} negative if a is newer than b, positive if older, 0 if equal
   */
  compareSemver(a, b) {
    for( let key of ['major', 'minor', 'patch'] ) {
      if( a[key] !== b[key] ) return b[key] - a[key];
    }

    let ap = a.prerelease, bp = b.prerelease;
    if( !ap.length && !bp.length ) return 0;
    if( !ap.length ) return -1;
    if( !bp.length ) return 1;

    for( let i = 0; i < Math.max(ap.length, bp.length); i++ ) {
      if( ap[i] === undefined ) return 1;
      if( bp[i] === undefined ) return -1;
      if( ap[i] === bp[i] ) continue;

      let an = /^\d+$/.test(ap[i]), bn = /^\d+$/.test(bp[i]);
      if( an && bn ) return parseInt(bp[i]) - parseInt(ap[i]);
      if( an ) return 1;
      if( bn ) return -1;
      return ap[i] < bp[i] ? 1 : -1;
    }
    return 0;
  }

  /**
   * @method sortVersions
   * @description Split versions into semver (newest first) and non-semver (original order).
   * Semver versions are limited to the newest 3 unless opts.all is set.
   *
   * @param {Array<String>} versions version strings
   * @param {Object} [opts={}]
   * @param {Boolean} [opts.all] do not limit the semver versions
   * @returns {Object} {semver: Array<String>, other: Array<String>, hidden: Number}
   */
  sortVersions(versions, opts={}) {
    let semver = [], other = [];
    for( let version of versions ) {
      let parsed = this.parseSemver(version);
      if( parsed ) semver.push({version, parsed});
      else other.push(version);
    }

    semver.sort((a, b) => this.compareSemver(a.parsed, b.parsed));
    semver = semver.map(v => v.version);

    let hidden = 0;
    if( !opts.all && semver.length > DEFAULT_LIMIT ) {
      hidden = semver.length - DEFAULT_LIMIT;
      semver = semver.slice(0, DEFAULT_LIMIT);
    }

    return {semver, other, hidden};
  }

}

const inst = new Semver();
export default inst;
