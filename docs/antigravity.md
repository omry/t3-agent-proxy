# Antigravity adapter candidate

`t3-antigravity-proxy` wraps Antigravity's `agy acp` executable. It shares the
Codex and Claude adapters' guidance rules, MCP proxy, setup page, diagnostics,
and process forwarding. An earlier policy passed a live T3 `proxy-check`
on 2026-12-04 with Antigravity 1.5.24 and T3 nightly 5611.

## Configure

From this checkout, run:

```sh
node bin/agy configure
```

Open the printed loopback URL and select the original `agy` or `antigravity`
executable. The default configuration is
`~/.config/t3-antigravity-proxy/config.json` (under `XDG_CONFIG_HOME` when set).
A minimal configuration is:

```json
{
  "realAntigravity": "/absolute/path/to/agy"
}
```

`T3_ANTIGRAVITY_PROXY_CONFIG` selects an absolute configuration path.
`T3_ANTIGRAVITY_PROXY_REAL_ANTIGRAVITY` overrides the executable path.
If a version manager installs Antigravity, select a path that follows the current
version, such as a `latest` link. A path to one version stays on that version.
The same seven guidance switches apply as for the other providers. T3 and
Antigravity retain control of permission modes and authentication.

Antigravity uses the [shared folder list](usage.md#extra-folders). T3 starts
Antigravity with its own profile and rewrites `settings.json` there at each
launch, so rules in `~/.gemini/antigravity-cli/settings.json` have no effect. The
proxy adds the folder rules to `config/config.json` in that profile. It records
the rules that it added, removes them when they leave the list, and keeps all
other rules.

Set `"requireIssueLinking": false` at the top level to make
[issue linking](usage.md#issue-linking) optional. The default is `true`.

The top-level boolean `requireCharts` defaults to `true`. Set it to `false`
to make charts optional for trends and comparisons. Explicit visual requests
still apply. The proxy keeps independently supplied working directories and
ACP session fields. It does not carry over workspace folder lists embedded in
T3's runtime block. Supply needed paths in a separate user message. The local
repository version-control directive remains. See [charts and
multi-folder workspaces](usage.md#charts-and-multi-folder-workspaces).
Changes apply to new ACP processes.

In T3, open Settings → Providers → Antigravity. Scroll below Antigravity setup
to Runtime, then set Binary path to:

```text
/absolute/path/to/checkout/bin/agy
```

Use a new Antigravity session after changing the path. An existing ACP process
keeps its original executable. Coordinate any shared backend restart first.
Send `proxy-check` and inspect the received instructions and tool metadata.
The local diagnostic is declared directly by the MCP proxy. Deferred tools
continue to use T3's `tool_search` and `tool_call`.

T3 nightly 5611 requires a custom executable to have the filename `agy` or
`antigravity`, either directly or after resolving its symlink. The source
entry file is therefore `bin/agy`; npm still installs the command
`t3-antigravity-proxy`.

## Protocol boundary

The captured T3 nightly is `0.1.14-nightly.20261202.5611`. Native Antigravity
`1.5.24` negotiates ACP v1 and supports the Antigravity system-prompt append.
The wrapper recognizes `acp` invocations; other commands, including help and
version probes, pass through. It does not change the negotiated protocol.

T3 supplies its version in the ACP initialize request. The version is used
for compatibility reporting only. Antigravity reports assumed compatibility,
even when that T3 version has Codex fixture coverage. Unsupported versions
still use the local policy.

ACP does not provide a developer-message field. T3 tags the instruction
block with `<t3_code_instructions>` and the user message with `<user_request>`.
In nightly 6627 the instruction block comes first. In nightly 6978 the
user message comes first, and the instruction block ends with a
`[T3 Code <digest>]` line. The digest is the first 16 hexadecimal digits of the
block's SHA-256 hash. The wrapper accepts both layouts. It checks the digest
and signs the rewritten block again, because T3 uses the digest to remove its
instructions from replayed messages. An envelope in the new layout with a
missing or incorrect digest stops forwarding with an error.
Only T3's exact framing marks an envelope: `<user_request>` on the first line,
then `</user_request>`, a blank line and `<t3_code_instructions>` on
consecutive lines. Other text that quotes the tags is forwarded unchanged.
The wrapper compares the complete instruction block with reviewed snapshots,
including mode-only snapshots. It preserves the user request, attachments
and app context. Ordinary follow-up messages need no tags.

For each tagged instruction block, the wrapper checks the current thread's
`interactionMode` with a read-only `orchestrator_capabilities` call. This
requires a successful T3 session whose MCP endpoint and authorization match
the launch environment. The wrapper uses stateless MCP 2026-07-28 and waits up
to two seconds. It verifies the response ID and checks `parentThreadId`
against `T3CODE_THREAD_ID`. It sends no prompt text and caches no mode.
Ordinary follow-up messages do not trigger the lookup.

The result describes the thread at lookup time. ACP supplies no matching
T3 turn ID. The independent lookup is the only source of Plan or Default
mode. If the lookup is unavailable or fails, the proxy reports
`acp_mode_unavailable` and tells the agent to limit work to read-only
investigation until the mode is known. This is an instruction, not a change
to the permissions of the process.

The proxy supplies conditional browser and device guidance regardless of
the envelope wording. A malformed tagged envelope stops forwarding with an
error. A follow-up that starts with the isolated `<t3_code_instructions>`
opening tag and has no closing instruction or user markers remains ordinary
user text. It does not trigger a mode lookup. Closing instruction or user
markers indicate envelope framing, so an incomplete frame fails closed. A
complete frame is treated as protocol on every turn. T3 does not provide a
provenance bit that distinguishes a literal, byte-identical example from a wire
envelope. Quote or escape the framing tags when you want to discuss a complete
envelope as text.

The wrapper keeps the local runtime identity and repository guidance. It puts
the PR instructions in the session append when that field is present on a
successful session, including an empty append field. Otherwise the runtime
block carries the PR instructions as a fallback. The wrapper does not extract
identity or workspace details from prose.

Antigravity 1.5.24 does not advertise HTTP MCP. T3 therefore launches its stdio
`acp-mcp-bridge`; the wrapper routes that bridge's endpoint through the shared
HTTP proxy while preserving its command, authentication and exposure settings.
Named T3 HTTP configurations are also handled. The inherited terminal fallback
endpoint uses the same proxy. Other MCP servers remain unchanged.

Deferred tool-search results receive the shared tool-description rewrites.
Identified waiting replies through `tool_call` receive the same guarded `next`
normalization as direct calls. The diagnostic makes an authenticated
`tools/list` request without the deferred-list filter to inspect complete tool
metadata. Normal tool exposure stays deferred. This does not change which
tools the caller may execute or grant permissions.

## Approval of the proxy check

Antigravity asks for approval before each T3 tool call in every mode except full
access. An unattended `proxy-check` would wait for that approval. At launch the
wrapper therefore adds two allow rules to `config/config.json` in T3's
Antigravity profile:

- `mcp(t3-code/proxy-check)`
- `mcp(t3-code/orchestrator_capabilities)`

Both tools only read. All other tools, commands and file changes keep their
approval rules. The wrapper does not change the rules that you added yourself.

Shell commands still need an approval. The check therefore tests
[shared folders](usage.md#extra-folders) with Antigravity's file tools: the agent writes one
named file to each write folder and reads one existing file in each read folder.
The proxy removes the written files after five minutes or when the session ends.

## Verification

Automated coverage checks captured default and plan/device envelopes, user
request preservation, session/resume correlation, session PR guidance, provider
configuration, setup, HTTP and stdio routing, authentication, deferred tool
search and calls, and diagnostic metadata. The full repository suite also
checks existing Codex and Claude behavior.

Native Antigravity 1.5.24 initialize passed through the wrapper with an empty
temporary profile on 2026-12-04. Reproduce it with
`node scripts/handshake-antigravity.mjs /absolute/path/to/agy`.
This is separate from a live model check. Initialize does not authenticate,
create a session, run inference, or prove that the model received rewritten
guidance.

An earlier live `proxy-check` passed all ten instruction compatibility checks on
T3 nightly 5611, Antigravity 1.5.24, and `gemini-4-neon-high` on 2026-12-04.
The session called the diagnostic and `orchestrator_capabilities` successfully
and inspected the received guidance and deferred tool descriptions. Device
guidance was not active; only its exposed descriptions were checked. This
does not demonstrate delegate timers, timeout recovery, or live device control.
A release still requires the review, CI and approval steps in RELEASE.md.
