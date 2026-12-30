# Releasing

The commit messages since the last release decide the next version and fill the changelog.

## Publish a version

1. On an up-to-date `main` with green CI, preview the changes with `just changelog`.
2. Run `just release 0.2.0` with the new version. It updates `package.json` and
   `docs/CHANGELOG.md`, commits, and creates the tag `v0.2.0`. It pushes nothing.
3. Read the commit. Then push it together with the tag: `git push --atomic origin main v0.2.0`.
4. The [Release workflow](../.github/workflows/release.yml) tests the package, stages it on npm, and drafts a
   GitHub release. Nothing is public yet.
5. Find the staged package with `npm stage list determinalism`, inspect it, and publish it with
   `npm stage approve <stage-id>`. This needs two-factor authentication.
6. Publish the draft release on GitHub. This also publishes the [website](../site/README.md).

Before 1.0, a breaking change or a new feature increments the minor version, and a fix increments the patch
version. To see what the commits suggest, run `cog --config .config/cog.toml bump --auto --dry-run`.

If something is wrong before step 5, run `npm stage reject <stage-id>`, delete the draft, and release a new
version. Do not move a tag that is already pushed.

## First release

Publish the first version by hand. Set up trusted publishing when you are ready to release the next
version.

1. Remove `"private": true` from `package.json` and replace the installation section of the README with
   `npm install --save-dev determinalism`.
2. Commit both changes and land them on `main`. Wait for green CI. Check that `git status --short` shows
   no changes before running `just release`. Cocogitto stops if the working tree is dirty.
3. Check which email address your npm account shows. npm publishes it with the package.
4. Create the version with `just release <version>`. Review the commit and tag.
5. From the clean checkout, run `npm login` and then `npm publish`.
6. Push the commit and tag together. The workflow sees that the version exists, skips the npm step and
   drafts the GitHub release. Review and publish the draft.

## Before the first automated release

In the GitHub settings, limit the `npm` environment to tags that match `v*`. When you are ready to
publish the next version, allow the workflow to stage packages.

```sh
npm trust github determinalism --file release.yml --repo bvc3at/determinalism --env npm --allow-stage-publish
```

npm requires a [first successful publish within two days](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry)
of creating the configuration. Complete the [release steps](#publish-a-version) within that window,
including approval on npm. If the configuration expires, delete it and create a new one.
