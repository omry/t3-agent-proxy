# T3 Agent Proxy

T3 Agent Proxy provides local compatibility wrappers for T3's Codex, Claude and
Antigravity providers. It supplies locally reviewed instructions and tool
descriptions so your workflow can control reviews, waits, tool selection, and
recovery. T3 itself is unchanged.

One npm package provides three executables:

| T3 provider | Executable | Protocol |
| --- | --- | --- |
| Codex | `t3-codex-proxy` | Codex app-server |
| Claude | `t3-claude-proxy` | Claude Agent SDK / stream-json |
| Antigravity | `t3-antigravity-proxy` | Agent Client Protocol (ACP) |

All adapters share the guidance rules, MCP proxy, diagnostics and process
forwarding. See [verification notes](docs/verification.md) for the scope of prior live checks.

The package requires Node.js 24+ and an existing executable for the provider
you use. It has no runtime dependencies. Codex supports npm-installed Windows
`codex.cmd`/`codex.bat` launchers. Claude requires its native executable; its
adapter has been verified locally on Linux.

## Why it exists

T3 adds orchestration guidance and tool descriptions to its agents. Some
releases have made that guidance too prescriptive for workflows that need to
keep their own review context, fixer assignment, wait deadlines, retry and
recovery rules, or tool choices. Browser instructions have also treated a URL
or page name as a reason to use browser automation even when an authenticated
API, CLI, or connector is the better interface.

## What it changes

- Supplies proxy-owned instructions. With the same configuration and
  independent operational metadata, changes to upstream instruction wording
  do not change the local instructions. Only `proxy-check` uses the snapshot comparison. The proxy
  withholds extra Codex application blocks in the T3 namespace.
- Strips a leading T3 notice on agent and automated Codex turns when the
  message has the recognized format, regardless of version. A separate
  developer label preserves the origin. If the proxy cannot separate the
  notice, it forwards the request intact. `proxy-check` reports the counts
  and flags changes to recognized wording.
- Supplies reviewed top-level descriptions for known tools. New tools keep
  their names and schema structure, but their descriptions are withheld.
  Upstream tool titles and `annotations.title` are withheld for known and new
  tools. Unreviewed schema `title`, `description`, `$comment`, and `examples`
  annotations are removed for known and new tools. Structural fields, property
  names, allowed values, defaults, and nonprose annotations remain intact.
- Lets your workflow control review routing,
  continuity, fixer assignment, delegate and PR waits, PR tool choice, device
  tool choice, environment linking, and browser versus API/CLI selection.
- Removes T3's sudo-password collection requirement and command recipe without
  adding an administrator-authentication policy.
- Set `"requireIssueLinking": false` in a provider configuration to remove
  T3's automatic issue-linking requirement. Explicit links remain available.
  PR linking is unchanged.
- Keeps T3's chart requirement by default. Set `"requireCharts": false` at
  the top level of the provider configuration to make charts optional for
  trends and comparisons. Explicit visual requests keep their delivery rules.
- Preserves separately supplied working directories, paths, model settings
  and user input. Details embedded only in a replaced instruction block,
  including workspace lists, model names, T3 subscription sharing and feedback
  settings, do not carry over. The local subagent instruction permits native
  tools only when T3 permits them. The proxy omits T3-specific `t3_feedback`
  wording and does not infer those settings.
- Supplies local `next` guidance in identified waiting replies and waiting
  schemas. Task identity, status, timeouts, schema structure and unrelated
  result data stay intact. It withholds prose annotations from input and output
  schemas and replaces recognized hints and matching output-schema literals
  with local wording.
- Routes T3 MCP connections through a loopback proxy and adds the read-only
  `proxy-check` diagnostic. Preserves authentication and stateless MCP metadata.
- Opens one [shared list of extra folders](docs/usage.md#extra-folders) in the
  sandbox and permission settings of every provider. `proxy-check` reports both
  proxy-process access and a test from the current agent turn.

Local instruction replacement also applies to unsupported versions. Claude's SDK combines T3
instructions, workspace details and custom launch text in one append field.
The proxy replaces the entire field. Custom appends and the embedded folder
list are lost. The working directory, separate directory arguments and user
messages stay intact. Antigravity checks the calling thread's interaction
mode through MCP when T3 supplies a scoped connection. If it cannot verify
the mode, the proxy tells the agent to limit work to read-only investigation. See
[instruction review](docs/usage.md#instruction-review) for provider limits.
The live diagnostic requires inspection of the actual context.

## Install and configure

The npm package is `t3-agent-proxy`. To test a local candidate, run the
configuration commands from its checkout:

```sh
node bin/t3-codex-proxy.mjs configure
node bin/t3-claude-proxy.mjs configure
node bin/agy configure
```

Configure only the providers you use. Each explicit `configure` command prints
a short-lived, token-protected loopback URL. Open it locally and select the
original provider executable, not a proxy. The page closes after saving.

To install the published release in the T3 backend environment, run:

```sh
npm install --global t3-agent-proxy
```

If you installed the old `t3-codex-proxy` npm package, remove it first to avoid
an executable-name collision:

```sh
npm uninstall --global t3-codex-proxy
npm install --global t3-agent-proxy
```

Run both commands in the same backend environment and npm prefix. Uninstalling
the old package preserves the provider configuration outside the package.

The provider commands are `t3-codex-proxy`, `t3-claude-proxy`, and
`t3-antigravity-proxy`. Their configuration locations and environment variables are provider-specific:

| Provider | Default configuration | Explicit path variable |
| --- | --- | --- |
| Codex | `~/.config/t3-codex-proxy/config.json` | `T3_CODEX_PROXY_CONFIG` |
| Claude | `~/.config/t3-claude-proxy/config.json` | `T3_CLAUDE_PROXY_CONFIG` |
| Antigravity | `~/.config/t3-antigravity-proxy/config.json` | `T3_ANTIGRAVITY_PROXY_CONFIG` |

All providers share the extra folders in `~/.config/t3-agent-proxy/folders.json`.
When set, `XDG_CONFIG_HOME` replaces `~/.config`. Existing Codex setup remains
valid. The package rename does not migrate provider configuration or change
which executable T3 launches.

## Configure T3

Set each provider's **Binary path** in **Settings → Providers** to its wrapper's
absolute executable path. For a source checkout, use the corresponding
`bin/t3-codex-proxy.mjs`, `bin/t3-claude-proxy.mjs`, or
`bin/agy`. After npm installation,
`command -v` with the provider command prints that path.

Codex's shared app-server requires a coordinated T3 restart to adopt a changed
executable. Claude uses the wrapper when T3 starts its next SDK process; its
configuration is read at process startup. Coordinate any interruption before
restarting a shared backend.

See [Codex configuration and compatibility](docs/usage.md) for extra folders,
version support and hot reload, and [Claude setup and limitations](docs/claude.md)
for its protocol, configuration and compatibility boundary. See
[Antigravity setup and limits](docs/antigravity.md) for the new ACP adapter.

## Check the installation

In a conversation using the configured provider, send:

```text
proxy-check
```

Claude may need ToolSearch to discover the `proxy-check` MCP tool. The diagnostic
checks actual received guidance and tool descriptions, MCP connectivity, and
any configured extra folders. Waiting-tool descriptions and complete
output schemas come from the authenticated upstream tool list after rewrites;
the model must inspect its own visible context before reporting PASS.
The separate upstream comparison flags changes for review even when all ten
compatibility checks pass.

See [verification notes](docs/verification.md) for live evidence and its limits.
A clean instruction check does not demonstrate timers or timeout recovery.

## Development

```sh
npm run check
npm test
npm run pack:check
```

See [RELEASE.md](RELEASE.md) for the release procedure. Publication requires
live verification, review, CI and explicit user approval. Use Sapling for
repository history and commits.

MIT licensed. See [LICENSE](LICENSE) and
[third-party notices](THIRD_PARTY_NOTICES.md).
