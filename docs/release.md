# Releases: tagging and registering

Before a release can be built, two things must exist:

1. A **git tag** in the source repository for the release version. Builds clone the repository at that tag (`git clone --branch <version>`).
2. A **build entry** for that version in the [cork-build-registry](https://github.com/ucd-library/cork-build-registry). The entry lists the versions of the project's dependencies to build with.

The tag name and the registry version must match exactly. Registry versions normally have no `v` prefix (e.g. `1.2.3`, not `v1.2.3`), so tag releases the same way.

## Commands

- [Registering a repository](#registering-a-repository): one time per project
- [build tag-release](#build-tag-release): tag the latest commit on a branch
- [build register-release](#build-register-release): add a release build to the cork-build-registry

---

## Registering a repository

A project must be registered in the cork-build-registry once before any of its versions can be built. This is a manual step:

1. Add a `.cork-build` file to the root of the source repository. It defines the images the repository produces and how to build them. See the [cork-build-registry README](https://github.com/ucd-library/cork-build-registry#cork-build-cork-build-configuration-file).
2. Add a `repositories/<project>.json` file to the cork-build-registry and commit it to `main`:

```json
{
  "repository": "https://github.com/ucd-library/my-project",

  "dependencies": {
    "init": "https://github.com/ucd-library/ucdlib-service-init"
  },

  "builds": {
    "main": {
      "init": "1.0.0"
    }
  }
}
```

| Property | Description |
|---|---|
| `repository` | Git repository URL. The project name comes from the last part of this path. |
| `dependencies` | Optional. Short names mapped to the repository URLs of other registered projects. |
| `builds` | Versions (git tags or branches) that can be built. Each one maps dependency short names to the dependency version to use. |

Run `cork-kube build list -p my-project` to check that the project and its versions show up.

---

## build tag-release

Tag the latest commit on a branch with a version tag. The tag is created on GitHub through the GitHub API (`gh`), so you don't need a local clone or a push.

The command shows the repository, the commit to be tagged, the latest existing semver tag, and the few commits before it. It then asks for confirmation before creating the tag.

```bash
cork-kube build tag-release <branch> <tag> [options]
```

**Arguments:**

| Argument | Description |
|---|---|
| `<branch>` | Branch whose latest commit is tagged |
| `<tag>` | Version tag to create (e.g. `1.2.3`). Use the same string you will register with `register-release`. |

**Options:**

| Flag | Description |
|---|---|
| `-p, --project <project>` | Project name as registered in the cork-build-registry. If omitted, the GitHub repository is detected from the current directory. |
| `--cork-build-registry <url>` | Override the remote cork-build-registry URL |
| `-d, --dry-run` | Show what would be tagged without creating the tag |

**Requirements:** the [GitHub CLI](https://cli.github.com) (`gh`), logged in with write access to the repository.

**Examples:**

```bash
# From inside the project's repository
cork-kube build tag-release main 1.2.3

# From anywhere, using the registry project name
cork-kube build tag-release main 1.2.3 -p my-project

# Preview only
cork-kube build tag-release main 1.2.3 -d
```

---

## build register-release

Add a release build entry to the project's `repositories/*.json` file in the cork-build-registry, then commit and push it to `main`.

This command needs a local checkout of the cork-build-registry. It uses the location set with `cork-kube build set-config -r <dir>`. If no location is set, it asks for the path and saves it. The checkout must be on `main` with no uncommitted changes. The command runs `git pull --ff-only` before making changes.

It runs interactively:

1. Shows the three most recent builds for the project.
2. Starts the new entry from the dependencies of the most recent numbered release (e.g. `1.2.2`, not `main`).
3. For each dependency, asks whether to **keep** it, **update** it to a new version, or **remove** it.
4. Lets you add new dependencies. A new dependency needs a repository URL unless it is already listed in `dependencies`.
5. Shows a summary and asks for confirmation. Then it writes the file, commits with the message `<project> <version>`, and pushes.

```bash
cork-kube build register-release <version> [options]
```

**Arguments:**

| Argument | Description |
|---|---|
| `<version>` | Release version to register (e.g. `1.2.3`). Must match the git tag. |

**Options:**

| Flag | Description |
|---|---|
| `-p, --project <project>` | Registry project name. If omitted, detected from the `origin` remote of the current directory's git repository. |
| `-d, --dry-run` | Go through the prompts and print the resulting build entry without writing or committing |

**Examples:**

```bash
# From inside the project's repository
cork-kube build register-release 1.2.3

# Explicit project, preview only
cork-kube build register-release 1.2.3 -p my-project -d
```

The command stops without making changes if the version is already registered, or if the project is not found in the registry.
