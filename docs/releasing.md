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
6. Publish the draft release on GitHub.

Before 1.0, a breaking change or a new feature increments the minor version, and a fix increments the patch
version. To see what the commits suggest, run `cog --config .config/cog.toml bump --auto --dry-run`.

If something is wrong before step 5, run `npm stage reject <stage-id>`, delete the draft, and release a new
version. Do not move a tag that is already pushed.

## First release

npm accepts a trusted publisher only for a package that exists, so the first version is published by hand.

1. Remove `"private": true` from `package.json`, and replace the installation section of the README with
   `npm install --save-dev determinalism`.
2. Check which email address your npm account shows. npm publishes it with the package.
3. Create the version with `just release <version>`.
4. Publish it from the clean checkout: `npm login`, then `npm publish`.
5. Push the commit and the tag. The workflow sees that the version exists, skips the npm step, and drafts the
   GitHub release.
6. Allow the workflow to stage later versions:

   ```sh
   npm trust github determinalism --file release.yml --repo bvc3at/determinalism --env npm --allow-stage-publish
   ```

7. In the GitHub settings, limit the environment `npm` to tags that match `v*`.
