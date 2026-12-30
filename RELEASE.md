# Release process

This repository publishes stable releases to npm and creates a matching GitHub
release. Use Sapling for repository history and commits.

## When the user is needed

Ask for the user's time at two points only:

1. **Approval.** Show the evidence for the candidate, then wait for approval to
   publish. Nothing leaves the local checkout before this point.
2. **YubiKey.** Ask for the npm login and publish approvals together, one right
   after the other. Expect two taps. Each link can expire after about five
   minutes, so confirm that the user is ready before you create the first one.

Do everything else without the user. Finish the PR, review, CI, merge and
package checks before you start the npm login. Do not start the login early to
save time, because the user then has to wait between the two taps. Tell the user
that they can leave, and send one message when only the taps remain.

## 1. Prepare the candidate

1. Set the intended version in `package.json` before the live check, so that
   the check covers the release candidate. Update the compatibility table and
   fixtures when the release changes supported behavior.
2. Run the complete checks:

   ```sh
   npm run check
   npm test
   npm run pack:check
   ```

3. For compatibility changes, run a live `proxy-check` in a running T3
   session for each changed provider adapter. For Codex, record whether the
   version is tested or assumed compatible. For Claude, record content-guarded
   compatibility with an unknown T3 version; do not infer a tested version range.
   If a report is UNKNOWN because evidence is missing, collect that evidence
   and keep the original report. Do not count UNKNOWN as a pass.
4. Commit the candidate locally and draft the release notes.
5. Show the user the live results, test results, changes and release notes. Wait
   for approval to publish. Do not push commits or create tags before approval.

## 2. Merge the PR without the user

1. Push the release branch and open or update the PR.
2. Request the independent review for the exact head. CI starts on its own. The
   macOS job is often the last to finish.
3. Wait for the review and every CI job. Confirm the exact head and base. If a
   fix changes the package contents, repeat the affected checks and show the
   user the new evidence.
4. Merge using the repository's enabled merge method. Record the resulting
   merge commit and verify that the merged tree matches the reviewed tree.

## 3. Build and publish npm

Finish steps 1 and 2 before you contact the user. Then run steps 3 and 4 back to
back.

1. Confirm that the version is not already published:

   ```sh
   npm view t3-agent-proxy@VERSION version
   ```

2. Build the package outside the checkout and inspect the actual tarball:

   ```sh
   mkdir -p /tmp/t3-agent-proxy-release-VERSION
   npm pack --cache /tmp/t3-agent-proxy-release-VERSION/cache \
     --json --pack-destination /tmp/t3-agent-proxy-release-VERSION
   ```

   Verify the version, file list, checksums, and that the contents match the
   reviewed checkout. Do not include review files, tests, temporary files, or
   credentials in the package.

3. Start npm's browser login with a private user config and give the user the
   approval URL. This is the first tap:

   ```sh
   npm login --auth-type=web --browser=false \
     --registry=https://registry.npmjs.org \
     --userconfig=/tmp/t3-agent-proxy-release-VERSION/npmrc \
     --cache=/tmp/t3-agent-proxy-release-VERSION/cache
   ```

   The user approves with their YubiKey. Continue the same pending command
   after approval. If the link expires, run the command again and send the new
   link. Never request or paste an npm token, PIN, OTP, or secret.

4. Publish the exact verified tarball with the public `latest` tag as soon as
   the login succeeds. npm can ask for a second approval. If it does, send that
   URL to the user at once. This is the second tap. Run the command in a
   terminal session (a PTY). Without one, npm exits with `EOTP` instead of
   waiting for the approval. If the link expires, confirm that the version is
   not on npm and that the user is ready, then run the command again:

   ```sh
   npm publish /tmp/t3-agent-proxy-release-VERSION/t3-agent-proxy-VERSION.tgz \
     --access=public --tag=latest --auth-type=web --browser=false \
     --registry=https://registry.npmjs.org \
     --userconfig=/tmp/t3-agent-proxy-release-VERSION/npmrc \
     --cache=/tmp/t3-agent-proxy-release-VERSION/cache
   ```

5. Wait for registry processing. Poll the version in the registry metadata, not
   the tarball URL. A request for the tarball before it is ready can leave a 404
   in the regional cache for five minutes. Then verify the version, `latest` tag,
   checksum, integrity, and downloaded tarball bytes. Remove the temporary npm
   config after publication.

## 4. Create the GitHub release

Create the tag and release at the verified merge commit. Include the release
notes, validation evidence, npm link, and any compatibility qualification:

```sh
gh release create vVERSION \
  --repo omry/t3-agent-proxy \
  --target MERGE_COMMIT \
  --title vVERSION \
  --latest \
  --notes-file RELEASE_NOTES.md
```

Verify that the tag points to `MERGE_COMMIT`, the release is published and not
draft or prerelease, and GitHub marks it as the latest release.

## 5. Close out

Record the npm and GitHub URLs, published checksums, merge commit, review and
CI evidence, and any assumed-compatibility qualification. Use `sl status` to
confirm that only intentional local files remain. Do not delete unrelated
review evidence or generated files that were present before the release.
