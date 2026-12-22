# Test in a fresh isolated environment

## 0. Current checkout and package smoke

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run test:package
npm pack --dry-run --ignore-scripts
```

`test:package` packs the current checkout, installs that tarball into a clean
temporary prefix, and drives the installed CLI, MCP tool list, guide tool, and
guide resource. The unit suite also proves that failed assets make no export
request before explicit confirmation and that Claude skill setup protects
unowned, edited, extra-file, and symlink targets while reporting partial setup
with a nonzero exit status.

## 1. Offline runtime test of the published release

From a checkout of this repository, with Docker running:

```sh
docker build --file test/isolated-release.Dockerfile --tag palatial-agent-isolation:0.1.1 .
docker run --rm --network none --read-only --tmpfs /tmp:rw,size=128m palatial-agent-isolation:0.1.1
```

The build downloads the **published release tarball**, verifies its fixed SHA-256, and installs it into a new Node.js 22 Linux image. It does not copy the application's source, host credentials, client configuration, or `node_modules` into the image.

The running container has no external network, host directory mounts, or real API key. A temporary local certificate enables verified HTTPS fixture endpoints on loopback. This is not a live Palatial service test.

The test exercises the installed CLI and actual stdio MCP protocol:

- Tool discovery and missing-credential handling in a clean user profile.
- Read-only authentication checks against the fixture API.
- Text, image, multiview, and CAD submission with real multipart HTTP transfers.
- Asynchronous status changes and local submission receipts.
- Download redirects to a different origin without forwarding the API key.
- ZIP bytes, SHA-256 receipts, and reuse without a second export call.
- Reconnecting to an existing asset after the MCP process restarts.
- Ambiguous create failure without an automatic retry, and cancellation.

Success ends with JSON containing `"overall": "passed"`, `"real_palatial_api_calls": 0`, and `"paid_generations": 0`. The container is removed automatically. The image remains available for another run.

If Docker is unavailable, the same fixture runner can exercise an already
checksum-verified release installation on the host by setting
`PALATIAL_AGENT_BIN` to that installed release's `bin/palatial-agent.js`. Record
that the host network was available; this is a fallback, not evidence of the
Docker network boundary.

## 2. Real terminal compatibility

Use a fresh VM, container, or OS user profile with Node.js 22+, and install Codex CLI and/or Claude Code through the client's official instructions. Install the release, then run:

```sh
palatial-agent setup --client both --dry-run
palatial-agent setup --client both
```

Run `palatial-agent doctor` in a terminal with isolated configuration.
A missing key should fail locally and an invalid key should explain how to authenticate.
A valid key should report workspace access without claiming creation permission.
Start a fresh session in each installed client and confirm that `palatial_agent` is listed.
Run `palatial-agent guide --topic parameters` in the terminal to read local guidance.
For Claude Code, confirm setup wrote the skill under the isolated home.
Do not submit a generation request for these checks.

The release smoke separately verified real Claude Code registration/connection and Codex configuration parsing. It did not run a model-driven generation conversation in either terminal.

### Installing a branch under test

To try a pull request before it is released, install the branch tarball:

```sh
npm install --global "https://codeload.github.com/PalatialSim/palatial-agent-tools/tar.gz/refs/heads/BRANCH"
```

Do not use `npm install --global "OWNER/REPO#BRANCH"` for this. A global
install of that spec can leave the package as a symlink into npm's cache
clone directory, which npm later prunes; the command then disappears with a
`command not found` that looks like a PATH problem and is not one. A local,
non-global install of the same spec behaves correctly, so verify a global
install globally. Confirm with `npm ls --global --depth=0`, which must print
a real version rather than a path, and remove any stale
`palatial-agent` link before reinstalling.

## 3. Live Palatial canary

Use a dedicated test workspace and its API key. Confirm that generation spend is authorized before this stage. Generation charges as stages complete; export itself does not consume tokens, but the first export requires a positive net balance. Prefer a Palatial-provided staging environment when available; this repository does not invent a staging URL or provide free test credits.

1. Install the exact release in the fresh environment.
2. Run `palatial-agent login` and `palatial-agent doctor`.
3. Request one simple text asset for a named simulator. Save its request receipt and asset ID.
4. Poll that ID until READY or a terminal failure. Stop on failure; inspect it before retrying.
5. Download once, retain the ZIP and SHA-256 receipt, and inspect the archive contents.
6. Open it in the requested simulator and perform the intended checks: load, materials, scale, collisions, and any required joints or interaction.
7. Report generation, artifact integrity, visual review, and native simulator acceptance separately. Revoke the temporary key afterward.

Repeat with a reference image and CAD only after the first canary passes. The fixture test cannot establish production API compatibility, asset quality, native simulator behavior, or real-world transfer.
