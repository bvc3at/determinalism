# Releasing

The commit messages since the last release decide the next version and fill the changelog.

## Publish a version

1. On an up-to-date `main` with green CI and no local changes, preview the changes with `just changelog`.
2. Run `just release 0.2.0` with the new version. It updates `package.json` and
   `docs/CHANGELOG.md`, commits, and creates the tag `v0.2.0`. It pushes nothing.
3. Read the commit. Then push it together with the tag: `git push --atomic origin main v0.2.0`.
   Only an administrator can do this, because `main` otherwise accepts only pull requests.
4. The [Release workflow](../.github/workflows/release.yml) tests the package, stages it on npm, and drafts a
   GitHub release. Nothing is public yet.
5. Find the staged package with `npm stage list determinalism`, inspect it, and publish it with
   `npm stage approve <stage-id>`. This needs two-factor authentication.
6. Publish the draft release on GitHub. This also publishes the [website](../site/README.md).

Before 1.0, a breaking change or a new feature increments the minor version, and a fix increments the patch
version. To see what the commits suggest, run `cog --config .config/cog.toml bump --auto --dry-run`.

If something is wrong before step 5, run `npm stage reject <stage-id>`, delete the draft, and release a new
version. Do not move a tag that is already pushed.

If the workflow fails after it staged the package, rerun only the failed jobs. npm does not stage the same
version twice.

## First release

npm connects a workflow only to a package that exists. Create the package with a placeholder first, so that the
first real version also comes from the workflow.

1. In an empty directory, create a `package.json` with the name `determinalism` and a version that you will not
   publish, such as `0.0.2`. Run `npm login`, and then `npm stage publish` with npm 12 or later. npm shows a
   public placeholder, `0.0.0-stage`, with the email address of your account. Your files stay staged.
2. Do not reject this staged version yet. If it is the only one, npm unpublishes the whole package and blocks
   the name for 24 hours.
3. Allow the workflow to stage packages:

   ```sh
   npm trust github determinalism --file release.yml --repo bvc3at/determinalism --env npm --allow-stage-publish
   ```

4. [Publish the first version](#publish-a-version) within two days, including the approval on npm. Otherwise the
   [configuration expires](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry).
   Then delete it and create a new one.
5. When the first version is public, reject the staged version from step 1. In the package settings on npm,
   select "Require two-factor authentication and disallow tokens".

The `npm` environment on GitHub must accept only tags that match `v*`.
