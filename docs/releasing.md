# Releasing

The commit messages since the last release decide the next version and fill the changelog.

## Publish a version

1. On an up-to-date `main` with green CI and no local changes, preview the changes with `just changelog`.
   GitHub does not start CI on `main` after an automatic merge of an agent update. If the last commit is one,
   run `gh workflow run ci.yml --ref main` first.
2. Run `just release 0.2.0` with the new version. It updates `package.json` and
   `docs/CHANGELOG.md`, commits, and creates the tag `v0.2.0`. It pushes nothing.
3. Read the commit. Then push it together with the tag: `git push --atomic origin main v0.2.0`.
   Only an administrator can do this, because `main` otherwise accepts only pull requests.
4. The [Release workflow](../.github/workflows/release.yml) tests the package, stages it on npm, and drafts a
   GitHub release. Nothing is public yet.
5. Find the staged package with `npm stage list determinalism` and get it with `npm stage download <stage-id>`.
   Its shasum must be the one in the log of the `Package` job. Install it in an empty project and try it. Then
   publish it with `npm stage approve <stage-id>`. This needs two-factor authentication.
6. Publish the draft release on GitHub. This also publishes the [website](../site/README.md).

Before 1.0, a breaking change or a new feature increments the minor version, and a fix increments the patch
version. To see what the commits suggest, run `cog --config .config/cog.toml bump --auto --dry-run`.

If something is wrong before step 5, run `npm stage reject <stage-id>`, delete the draft, and release a new
version. Do not move a tag that is already pushed.

## If the workflow fails

- **Package.** After a temporary problem, rerun the failed jobs. If the fix needs another commit, release a new
  version.
- **Stage on npm.** Find the request that failed in the log. Before you try again, look for the version in
  `npm stage list determinalism`, because npm does not stage the same version twice.
- **Draft the GitHub release.** Rerun only the failed jobs. Delete an incomplete draft first.

npm can refuse the workflow with `OIDC token exchange error` although the settings are right. This is a
[known problem](https://github.com/npm/cli/issues/9969) of new repositories. In this case, stage the package that
the workflow built:

```sh
gh run download <run-id> --name release
npm stage publish ./determinalism-0.2.0.tgz
```

Continue with step 5. When the version is public, rerun the failed jobs. They skip npm and draft the GitHub
release. A version that you stage by hand has no provenance statement.

## First release

npm connects a workflow only to a package that exists. Publish a version without code first, so that the first
real version can come from the workflow.

1. In an empty directory, create a short `README.md` and a `package.json` with the name `determinalism` and the
   version `0.0.2`. Run `npm login`, and then `npm publish`. npm shows the email address of your account with the
   package.

   Do not use `npm stage publish` here. If you reject the only staged version of a new package, npm unpublishes
   the package and blocks its name for 24 hours.
2. Allow the workflow to stage packages:

   ```sh
   npm trust github determinalism --file release.yml --repo bvc3at/determinalism --env npm --allow-stage-publish
   ```

3. [Publish the first version](#publish-a-version) within two days, including the approval on npm. Otherwise the
   [configuration expires](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry).
   Then delete it and create a new one. A version that you stage by hand does not count.
4. When the first version is public, run `npm deprecate determinalism@0.0.2 "Use a later version."`. In the
   package settings on npm, select "Require two-factor authentication and disallow tokens".

The `npm` environment on GitHub must accept only tags that match `v*`.
