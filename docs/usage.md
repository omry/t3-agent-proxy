# Codex adapter usage and compatibility

Detailed reference for the Codex adapter of [T3 Agent Proxy](../README.md).
For Claude, see [Claude setup and limitations](claude.md).

## Backend environment

Requires Node.js 24+ and an existing Codex CLI provider. Native Windows npm
launchers (`codex.cmd` and `codex.bat`) are supported. For the Windows desktop
app with a WSL backend, use paths and Node.js from inside that backend.

## Published installation

If the old `t3-codex-proxy` npm package is installed, run
`npm uninstall --global t3-codex-proxy` first in the same backend environment
and npm prefix. This avoids an executable-name collision and preserves the
provider configuration outside the package.

Install the package globally in the backend environment:

```sh
npm install --global t3-agent-proxy
t3-codex-proxy configure
```

`configure` is an explicit one-shot setup command. It prints a short-lived,
token-protected loopback URL, does not open a browser, and
does not run during normal T3 startup. The page writes the user configuration
to `$XDG_CONFIG_HOME/t3-codex-proxy/config.json`, or
`~/.config/t3-codex-proxy/config.json` when `XDG_CONFIG_HOME` is unset.
`T3_CODEX_PROXY_CONFIG` can select another absolute file. If setup has not
been completed, the wrapper exits with a message telling the user to run
`t3-codex-proxy configure`.

The setup server binds to loopback, uses a one-time random URL token, checks
the request host and origin, serves no external assets, and closes after a
successful save or timeout. Configuration writes are atomic and use restrictive
permissions. The normal app-server process never exposes this page.

## Configure T3

1. In T3 Code, open **Settings → Providers → Codex**.
2. Select the provider that uses your Codex CLI.
3. Set its **Binary path** to the absolute path printed by
   `command -v t3-codex-proxy`. On Windows PowerShell, use the path returned by
   Get-Command t3-codex-proxy.
4. Fully quit and reopen T3 Code so its shared app-server starts through the
   wrapper.
5. Resume an existing conversation or open a new one with that provider and
   send `proxy-check`.

Existing conversations use the wrapper when resumed after the restart. A new
conversation is not required. Changes to `requireCharts`, `requireIssueLinking`, overrides and the shared
folder list reload for later turns. Changes to `realCodex` require another T3 restart.

## Configuration file

The setup page edits a file with this shape:

```json
{
  "realCodex": "/absolute/path/to/codex",
  "requireCharts": true,
  "requireIssueLinking": true,
  "overrides": {
    "reviewWorkflow": true,
    "prWaiting": true,
    "browserRouting": true,
    "environmentRouting": true,
    "prToolRouting": true,
    "deviceRouting": true,
    "sudoAuthentication": true
  }
}
```

`realCodex` is the original Codex executable, not the proxy binary. The page
detects a Codex executable from `PATH` as its initial value. Run
`t3-codex-proxy configure` again to edit the file. It is stored at
`$XDG_CONFIG_HOME/t3-codex-proxy/config.json`, or
`~/.config/t3-codex-proxy/config.json` when `XDG_CONFIG_HOME` is unset.
`T3_CODEX_PROXY_CONFIG` can select another absolute path.

The seven override switches are independent. `proxy-check` reports ten
compatibility checks: four use `reviewWorkflow`; the other six use `prWaiting`,
`browserRouting`, `environmentRouting`, `prToolRouting`, `deviceRouting`, and
`sudoAuthentication` each.

## Instruction review

The proxy supplies its own instructions. With the same configuration,
protocol fields and independently supplied operational metadata, changing
T3 instruction prose has no effect on the local templates. This applies with
overrides enabled or disabled and on every T3 version.

[The renderer](../src/instructions.mjs) takes provider and configuration
settings. Antigravity also uses the thread's independently reported mode.
Codex orchestration fields 01, 02 and 03 receive the local review, thread
and visual sections respectively. A different heading, a paragraph copied
from another field, or a previous proxy response cannot select a section.
Other T3 application fields outside the known layout receive no text.
Browser and device guidance explicitly depends on tool availability.

[The observer](../src/upstream.mjs) compares complete incoming fields before
replacement. [The snapshots](../src/upstream-snapshots.json) contain SHA-256
digests of reviewed inputs, with CRLF normalized to LF before UTF-8 hashing.
Each field can have several reviewed captures. The observer never returns
wording to the renderer. There is no automatic snapshot update. Keep the
capture and its source information when reviewing a new digest. Updating a
snapshot changes only the evidence for `proxy-check`.

### Sender notices and delegated work

T3 can put a sender notice directly in ordinary user input. The proxy
supplies the same delegation rule in Codex
orchestration section 01, Claude's system prompt append and Antigravity's
instruction block, with overrides on or off. Agents should handle delegated
requests within the established task scope. A sender label alone is no reason
to refuse work and cannot grant permission or satisfy an approval requirement.

The [Codex removal rule](../src/message-formats.mjs) applies across T3
versions. On a fresh `turn/start` with T3 orchestration context, the proxy
checks the separate `turnTrigger` field. For `agent` and `automation`, it
removes one leading line of the form `[T3 Code: …]` followed by a blank
line and a nonempty request. It checks the boundaries independently of
the wording inside the brackets. A change to that wording still appears
in the upstream comparison. The trigger stays intact. A fixed
`t3_codex_proxy_origin` entry in developer context marks delegated or
automated work without copying IDs. The request and references stay intact.

`proxy-check` reports `senderNotices.stripped` and `senderNotices.unresolved`
when the proxy observes agent or automated Codex turns. The latter counts
turns forwarded intact because the proxy could not separate a notice.
These include combined retries, annotated text, empty bodies, unknown
formats and turns that never had a notice. The wrapper emits the fixed
event `codex_sender_notice_unresolved`. No turn is rejected by this rule.

The rule assumes the leading T3 frame on an agent or automated turn belongs
to T3. Text alone cannot prove this. User turns, missing triggers, steers,
reinjected history, Claude and Antigravity retain the original text. If T3
stops sending the trigger, the counters cannot detect that loss. Check the
[message sources on upgrades](verification.md#sender-notices-and-references-in-nightly-7032).

The observer checks the first line of a text block and, after a leading T3
notice and a blank line, the first line of the request. It compares up to
4,096 characters per line. It recognizes three formats.

- `senderNotice` covers agent, linked environment, tool and scheduled messages.
- `messageReference` covers a pointer to a message via `t3_thread_read`.
- `taskReference` covers one or more completed tasks reported via `task_status`.

The observer normalizes identifiers and treats lists of two or more task IDs
as one format. It records only a fixed label and status. It does not log message
text or identifiers. Oversized or malformed reference arguments can produce
Unknown. A pasted example can match, and a missing or renamed prefix can go
undetected. These checks cannot establish who sent a message. Their results
never select instructions, change permissions or cause a tool call.

### Reviewing local wording and tool metadata

Every change to delivered wording requires explicit approval. Review the
local text and affected settings separately from any change to the comparison
baseline. Update the local instructions or
[short tool descriptions](../src/tool-descriptions.json) and test the result
against both captured and changed input.

Known tools receive local top-level descriptions. The proxy withholds top-level
`title` and `annotations.title` on known and new tools. New tools keep their
names and other metadata, but their top-level descriptions are withheld. The
comparison records the fixed `toolTitle` surface as Unknown because it has no
reviewed baseline. The `toolTitle` observation contains only that fixed label
and status. It never includes a tool name or title text. Other comparison
surfaces may identify a tool by name. For all tools, the proxy compares and
removes `title`, `description`, `$comment` and `examples`
annotations from input and output schema nodes. It follows JSON Schema
positions, including nested schemas and alternatives. It keeps property names,
structural fields, allowed values, `const`, `enum`, `default` data and nonprose
annotations. Removing observed annotations adds Unknown evidence because they
have no review baseline. Any Changed observation takes precedence over that
evidence. The waiting-tool `next` guidance below continues to use local
wording. The same policy applies to direct discovery and deferred search.

[Claude](claude.md) replaces the entire SDK append. Separate user messages,
system prompts and directory arguments remain intact. [Antigravity](antigravity.md)
keeps the tagged user request separate and checks the calling thread's
interaction mode through MCP. Claude comparison treats complete
`<workspace_folders>` blocks as unassessed metadata. The reviewed
`<runtime_info>` block remains part of the comparison.

Settings that appear only in replaced T3 text do not carry over. This includes
the T3 subscription-sharing setting, which can disable native subagents, and
T3 feedback settings. The proxy does not infer those settings from replaced
text. The shared review instruction permits native tools only when T3 permits
them and uses `delegate_task` when native subagents are disabled or unavailable.
T3 feedback wording such as `t3_feedback` is omitted with the replaced field.
The proxy does not add a feedback policy.

### Issue linking

The top-level boolean `requireIssueLinking` defaults to `true`. Set it to
`false` or clear **Require linking issues you work on or file in T3** in
the setup page to remove the requirement from local runtime instructions
and the `link_issue` tool description. The tool remains available for explicit
requests. This setting leaves issue creation, existing links, PR linking,
PR waits and PR tool selection unchanged.

After changing the setting, check
the runtime instructions and the tool description in a fresh session if
the client still has an earlier tool list.

### Charts and multi-folder workspaces

The top-level boolean `requireCharts` defaults to `true` and requires charts
for trends and comparisons. Set it to `false` or clear **Require charts for trends and
comparisons** in the setup page to remove the automatic chart requirement.
The agent can still choose a chart. Explicit visual requests, HTML preview
and rendering instructions, and image file delivery remain unchanged.
This setting works independently of `overrides.browserRouting`.

The runtime guidance for every provider tells agents to follow each
repository's version-control rules and commit separately. A separate
Codex workspace field receives the same rule. The proxy keeps
independently supplied working directories and other operational fields.
It does not reconstruct folder lists, model names or reasoning effort from
T3 prose. If an agent needs a path supplied only in that prose, include it
in a separate user message.

## Versions

The wrapper forwards initialization unchanged and records the T3 version for
compatibility reporting. The version does not select sender removal or wording.

Prerelease and nightly matching ranges use optional inclusive `min` and `max` bounds:

- `{ "min": "X" }`: X and newer.
- `{ "max": "Y" }`: Y and older.
- Both bounds: the inclusive interval. Equal bounds: one exact version.

Prerelease versions use semantic ordering, including nightly numeric components. The
registry labels versions through `0.1.3-nightly.20261025.3655` as `legacy`
and versions from `0.1.3-nightly.20261025.3669` onward as `current`.
The gap between those bounds is unsupported. See
[the registry](../src/compatibility.mjs).

Stable releases require an explicit version-to-fix-set entry in `STABLE_FIX_SETS`.
Each supported stable release must have a captured guidance fixture and regression
coverage. A stable release never inherits support from a range, even when its
version falls inside one. Stable `0.1.3` currently selects `current`. Build metadata
does not change version selection: `0.1.3+build.7` selects the `0.1.3` entry.

Matching ranges define support for prerelease and nightly versions, including
newer nightlies in the latest open-ended range. Exact-version test coverage is
separate. Automated fixture and isolated real-Codex checks cover these exact releases:

- `0.1.3-nightly.20261025.3655`
- `0.1.3-nightly.20261025.3669`
- `0.1.3-nightly.20261027.3754`
- `0.1.3`
- `0.1.7-nightly.20261031.3991` (live PR/browser wording; unchanged inputs
  retained from the earlier fixture)
- `0.1.7-nightly.20261103.4119` (live PR/batch-linking wording and native-delegation
  bullet; other inputs retained from the 3991 fixture)
- `0.1.10-nightly.20261112.4580` (live PR-linking wording; other inputs retained
  from the 4119 fixture)

The partial `0.1.14-nightly.20261202.5611` capture covers orchestration,
browser/device guidance, the PR block, and selected tool descriptions. The
current rules preserve its handoff and `deviceId` changes and remove T3's sudo
instructions without adding a replacement policy. Complete exact-version tool
schemas and waiting results were not captured, so 5611 remains assumed compatible.

The partial `0.1.16-nightly.20261212.6106` capture covers PR waiting and
tool choice, machine routing, the visuals section and the multi-folder
directive. This nightly remains assumed compatible. See the
[verification results](verification.md#nightly-6106-guidance).

The partial `0.1.18-nightly.20261222.6627` capture covers the three Codex
orchestration sections, 14 tool descriptions and seven message formats.
This nightly remains assumed compatible. See the
[verification results](verification.md#proxy-0116-and-t3-nightly-6627).

The partial `0.1.19-nightly.20261229.6978` capture covers the three Codex
orchestration sections, the request-first Antigravity envelope and the renamed
message-source bundles. Tool descriptions and complete Codex and Claude
captures remain unrecorded. This nightly remains assumed compatible.
See the [verification results](verification.md#proxy-0117-and-t3-nightly-6978).

The partial `0.1.19-nightly.20261230.7032` capture covers the three
orchestration sections, the PR block, the Claude append, the Antigravity
instructions, 17 tool descriptions and eight message formats. Tool schemas and
waiting results remain unrecorded. This nightly remains assumed compatible.
See the [verification results](verification.md#proxy-0118-and-t3-nightly-7032).

The diagnostic describes new prerelease versions in a matching range as
assumed compatible. Exact-version
test coverage is recorded separately in its raw data.
Missing, invalid, unmatched or unsupported versions produce
`unsupported_t3_version`. The proxy still applies its current local policy.
This does not establish compatibility. Warnings do not stop Codex startup.

The review fix lets the workflow choose available review tools, review context,
reviewer continuity, and the fixer, including for small findings. T3-specific
review calls apply only when the workflow uses T3 delegates. Without a workflow
assignment, the parent still fixes small findings itself.
The same `reviewWorkflow` setting controls waiting guidance. A workflow
can choose supported bounded waits or paced status checks and specify
deadlines and recovery. A timeout does not cancel a task or prove completion.
The proxy supplies guidance only. It has no timer or scheduler.

For `delegate_task`, `task_status` and `t3_thread_wait`, the proxy replaces
the string `next` field of an identified result. The result and schema
use the same conditional wording. The instruction to wait for a completion
notification applies only to starting or running tasks. Structured and JSON-text
results follow the same rule. The proxy keeps task IDs, status, timeout facts,
summaries and unrelated data. Errors and unidentified result shapes pass through.
For these tools it also replaces string guidance in `properties.next` in output
schemas, including `const`, `enum`, `description`, `default` and alternatives
under `allOf`, `anyOf` and `oneOf`. It leaves other properties alone.

The `prWaiting` setting controls the runtime PR instructions and
`watch_pull_request` description. Before choosing T3
watching, check the selected workflow and applicable skills for an integrated
PR review/check mechanism. A standalone prerequisite PR does not automatically
leave that workflow. When applicable, use its request, polling, evidence,
retry, recovery, and completion gates, preserving its deadlines and retry limits.
Use T3 watching as a fallback only after establishing that no workflow wait
mechanism applies. Notifications may supplement workflow waits; they do not
satisfy or replace the gates. Watching for a later owner merge must not bypass
CI/review qualification. This changes delivered guidance; it does not guarantee
that a model correctly classifies every PR.

Repeat the README installation check after upgrading to detect any changed
instruction wording.

The independent `prToolRouting` override lets the user or workflow choose
PR tools, including `gh` and `cafe`. Otherwise it prefers available T3 PR
tools. PR linking remains required.

The `browserRouting` override prioritizes the user's selected tools and
workflow, then suitable authenticated APIs, CLIs or connectors. A URL alone
does not request automation. Browser automation remains available when
requested or needed.

The `environmentRouting` override requires an explicit request for T3
environment linking or delegation to another machine through T3. Naming a
host for debugging does not request linking. The local instructions cover
`environmentId`, `threadId` and `t3_thread_handoff`.

The `deviceRouting` override lets the workflow choose device tools and
recovery. Otherwise, use T3 device tools when available. Keep T3 sessions
pinned and never reuse or close another session. The presence of instructions
does not establish that a capability is available.

The `sudoAuthentication` override keeps the non-sudo secret handling and
scheduling instructions. It omits T3's sudo-password collection requirement
and command recipe. It adds no administrator-authentication policy.

## Overrides and diagnostics

The user config has an optional `overrides` object. In an unpacked checkout,
`config.local.json` remains a development fallback. `reviewWorkflow`,
`prWaiting`, `browserRouting`, `environmentRouting`, `prToolRouting`,
`deviceRouting`, and `sudoAuthentication` each default to
`true`. An explicit `false` selects the approved standard wording for that
behavior. It does not allow new upstream wording through. Unknown names, null, arrays,
and non-boolean values are rejected. Legacy unrelated top-level properties
remain ignored. The executable environment override does not override these flags.

The proxy watches its configuration while the app-server runs. Valid changes to
`requireCharts`, `requireIssueLinking`, overrides and the shared folder list apply to subsequent turns. A malformed edit keeps
the last valid configuration. Changes to `realCodex` require a T3 restart
because the Codex child is already running. Neither disabling a fix nor
restarting erases older instructions already retained in conversation history.

### Extra folders

Codex, Claude and Antigravity share one list of extra folders. The setup page
of each provider edits the same file, `~/.config/t3-agent-proxy/folders.json`
(under `XDG_CONFIG_HOME` when set). `T3_AGENT_PROXY_FOLDERS` selects another
absolute path.

```json
{
  "write": ["~/.local/state/example"],
  "read": ["~/.config/example"]
}
```

Paths must be absolute or start with `~/`. Write access includes read access.
There are no per-provider entries.

| Provider | `write` | `read` |
| --- | --- | --- |
| Codex | Added to `workspaceWrite` turns. Read-only and full-access turns stay unchanged. | No change. This list does not alter what Codex can read. |
| Claude | `permissions.additionalDirectories` and `sandbox.filesystem.allowWrite` | A `Read` allow rule |
| Antigravity | A `write_file` allow rule | A `read_file` allow rule |

This list only opens folders. A `read` entry does not block writing when the
provider allows it for another reason, for example when Claude's own sandbox is
off. It is not a deny list.

Codex applies a changed list to later turns. Claude and Antigravity apply it to
new sessions. If the file is invalid, no extra folders are open and `proxy-check`
reports the problem. The agents still start.

Before 0.1.19 only Codex had such a list, `additionalWritableRoots` in its own
configuration. Codex still reads that setting and the
`T3_CODEX_PROXY_ADDITIONAL_WRITABLE_ROOTS` variable when `folders.json` does not
exist. When you save the Codex setup page, it moves the setting into the shared
list. The other providers can then use those folders too.

The proxy adds a read-only `proxy-check` tool on the final MCP discovery page.
For a `turn/start` request whose only input is the exact text `proxy-check` or
`proxy_check` (ignoring surrounding whitespace), and which carries T3's
application runtime context, the wrapper adds a small application-context hint
to discover and call that tool when the trigger is `user` or absent. Agent and
automated triggers do not get this hint. The user input stays unchanged. Discussion of
the command and requests with attachments do not trigger this hint. This local
diagnostic routing is independent of the seven guidance override switches.
The agent still makes the tool call and writes the final answer; this is not a
direct chat-command response from the wrapper.
The result includes a read-only writable-root block with one row per configured
directory. When roots are configured, the checklist gives the agent a
create/verify/delete marker test to run in the current turn. Each row has one
status symbol: `✅` only when both the proxy process and agent turn pass; `❌`
when either check fails; or `❓` when the turn check is unavailable. The text
after the symbol names the failed or missing check. Antigravity runs this test
with its file tools instead of a shell, because it asks before each command. The proxy-side status alone
does not prove access from the agent's sandbox and does not create marker
files. Each row renders the full absolute directory path as a Markdown link.
Both `t3-code` and `t3-code-direct` use the same proxy policy. The wrapper keeps
their enabled/disabled tool lists, direct-exposure settings, authentication and
timeouts intact. A rewritten regular discovery list alone does not prove that
the model-visible direct tools were rewritten; verify those descriptions too.
It handles the diagnostic locally, using an upstream `tools/list` request with the
caller's route, authentication, and session to verify access. Authentication
failures pass through. Only identified waiting-tool replies with a string
`next` hint receive the bounded guidance change described above. Other results
remain opaque.
The check returns plain-language configuration and compatibility facts,
and a configuration-specific checklist for the agent's next inference. Raw
process-wide rewrite counts and exact-version test coverage remain in
`structuredContent` for debugging. It contains no executable path, credentials,
original prompts, or conversation text.

The agent must compare its actual guidance with the reported expectations and
make one read-only `orchestrator_capabilities` call. A rewrite count is not proof
of the current conversation's context. Process-wide unmatched text does not
by itself indicate conflicting instructions in this conversation. The agent
reports a short overall result, one installation sentence with the T3 version,
compatibility qualification, and connection status, then "Compatibility checks
(10):" with exactly ten bullets: review context and continuity, PR waiting,
browser routing, review-tool routing, fixer assignment, delegate waiting and
recovery, environment routing, PR tool routing, device routing, and sudo authentication.
Checks 1, 4, 5, and 6 use `reviewWorkflow`;
check 2 uses `prWaiting`; check 3 uses `browserRouting`; and check 7 uses
`environmentRouting`; check 8 uses `prToolRouting`; check 9 uses `deviceRouting`;
check 10 uses `sudoAuthentication`.
Each bullet shows its
PASS/FAIL/UNKNOWN result and a short reason, along with whether its
override is enabled or disabled. The overall result is green only when all ten
checks pass. The overall result and each bullet use ✅ for pass, ❌ for failure,
and ❓ for missing evidence. A disabled override can still pass. Installation
facts have no PASS labels. It omits raw counters and internal identifiers unless
requested. New prerelease versions in a matching range are assumed compatible
without an exact-version coverage warning. Unlisted stable releases are unsupported.
Missing evidence about received
guidance or connectivity is UNKNOWN.

The sudo-authentication check inspects received instructions only. It must fail
if T3's original sudo password collection or command recipe remains visible,
or the proxy adds a replacement sudo policy. The user's own instructions apply
independently and do not require another proxy policy sentence. No sudo command,
password request, or administrator-authentication prompt is needed for this check.

The PR-waiting check inspects the received developer guidance and the effective
`watch_pull_request` description. Known unconditional watching or end-turn
instructions in the description fail the enabled check, even when developer
guidance gives the workflow priority. Missing metadata or no detected conflict
does not establish a pass; the agent must inspect its current context. A disabled
override verifies the approved standard wording.

The delegate-waiting check inspects actual T3 instructions, the `delegate_task`,
`task_status` and `t3_thread_wait` descriptions, output schemas, and any
already-visible `next` results. The diagnostic scans the current upstream
discovery response after applying the configured rewrites. It reports known
unconditional end-turn and no-wait instructions as failure evidence when the
override is enabled. Workflow-priority developer guidance does not excuse a
remaining conflicting instruction. Partial discovery or no detected conflict
does not prove compatibility; the agent must inspect the remaining context.
Missing evidence is UNKNOWN. PASS requires explicit workflow control of
supported bounded waits, deadlines and recovery, including retaining task
identity after a timeout, with no remaining unconditional waiting restrictions.
When disabled, PASS verifies the approved standard guidance. It does not establish bounded-wait support.
The proxy does not implement delegate deadlines or guarantee timers, and it
preserves result facts while normalizing waiting hints. This diagnostic checks instruction
consistency; it does not demonstrate agent waiting or timeout recovery.
The diagnostic does not create delegates,
watches, schedules, or messages. T3 has no knowledge of this diagnostic tool,
and existing T3 watch notifications remain unchanged.

`proxy-check` reports `upstreamComparison` separately from the ten checks.

- ✅ Unchanged — matches the reviewed snapshot.
- ⚠️ Changed — upstream wording needs review.
- ❓ Unknown — insufficient evidence to compare.

Any Changed observation takes precedence over Unknown evidence. Otherwise an
Unknown observed field, unassessed metadata, or a lack of compared fields makes
the comparison Unknown. The comparison covers observed instruction text, tool
descriptions, tool titles, schema annotations and recognized message formats.
It cannot cover the full upstream runtime. Schema annotation text has no baseline, so removing observed
annotations adds Unknown evidence. New tool and context names have no wording
baseline.
Explicitly framed runtime identity and workspace blocks are opaque, unassessed
metadata. Their names appear in `unassessedMetadata` and do not count as
compared instruction surfaces. Their presence makes an otherwise matching
comparison Unknown. Absent or malformed metadata and missing instruction
evidence also remain Unknown. The proxy cannot detect all missing blocks, absent
tools or changes to unrecognized transports. Whole-field comparisons for Claude
append/hook and ACP envelopes report which configured feature controls are
carried by a changed field; they do not identify a changed sentence or claim
that every feature's wording changed. Comparisons cover the lifetime of the
policy instance, which may serve several threads. A configuration reload can
reset the observations.
The report uses fixed labels, including `newTool` for unreviewed tool names
and `toolTitle` for unreviewed titles. The `toolTitle` observation never
includes tool names or title text. The report does not echo unreviewed
descriptions or schema annotations. Inspect
received guidance separately to assess compatibility. A newer nightly without
exact fixture coverage still produces an informational notice.

## Existing conversations

After restarting the backend, existing Codex conversations using the configured
provider also run through the wrapper when resumed. New developer context and
MCP discovery are filtered. The resumed development conversation was verified
after the restart; creating a new conversation is not required to activate
the wrapper for an existing thread.

When T3 resumes a native Codex thread, the wrapper checks that Codex selected
the requested model provider. An explicit provider on the resume request takes
priority. Otherwise the wrapper uses the provider from `config/read` for the
thread's working directory. If T3 omits `cwd`, the wrapper can identify the
directory from an earlier thread response or the matching resume response.
It never uses another project's most recent configuration as a fallback.

The wrapper holds new turns and steering messages for up to 60 seconds
while it verifies a resume. If the provider is unknown or does not match,
the wrapper reports a resume error to T3. Each blocked request gets its
own error, so the app server stays available for recovery. A successful
retry permits input again. T3 controls any transfer of conversation history.

The proxy does not scrub conversation history. Original developer guidance
already stored in an older conversation can remain alongside the new guidance.
A fresh conversation was used for validation to check delivery without that
older context.

## Codex updates

The wrapper does not update Codex. Stop T3 Code so its shared app-server is no
longer running, update Codex with the package manager used by the installation,
then reopen T3 Code. This keeps package-manager ownership and configuration in
the installation that provided Codex.

`--version`, help, and app-server tooling commands pass through to the
configured executable. T3's own Update action is unavailable while the custom
wrapper binary path is configured.

## Roll back

1. Stop the affected provider's running sessions through T3.
2. Restore its recorded original binary path and launch arguments.
3. Restart the provider and use a new conversation. T3's normal start/resume/fork
   configuration must supply its original MCP endpoint again.

The wrapper's HTTP listener ends with the wrapper process. There is no daemon,
service, container, or global Codex configuration to uninstall. Remove the
package after stopping the wrapper if you no longer need it. No files in T3's
installation or shared workflow files are changed.

Rollback restores normal instruction delivery for new turns and sessions. It
does not erase rewritten instructions already stored in conversation history.
Likewise, installation does not erase original instructions in an old history.

## Compatibility and diagnostics

- Supports Codex app-server over newline-delimited JSON on stdio. Non-stdio
  app-server listeners are rejected. App-server tooling subcommands pass through.
- Filters `turn/start` entries of kind `application` under `t3_code_`. Known
  entries cover orchestration, runtime, workspace and tools.
  For `thread/inject_items`, only corresponding tagged developer `input_text`
  messages are filtered. Reinjected user and untrusted context stay unchanged.
- Redirects the flat dotted config used by T3 on `thread/start`, `thread/resume`,
  and `thread/fork`; nested `mcp_servers` config is also supported. A resume
  without config passes through. After a wrapper restart, T3 must supply the
  fresh original endpoint. Bare resumes of persisted proxy URLs are not repaired.
  An explicitly supplied old proxy URL is rejected.
- T3 supplies the runtime endpoint in the inspected release. Custom launch-arg
  overrides for `mcp_servers.t3-code` are rejected; move those out before using
  this package. Global custom MCP configuration is not migrated by the wrapper.
- Upstream endpoints must use HTTP(S) on `127.0.0.1`, `localhost`, or `::1`.
  The local listener binds to `127.0.0.1` with a random route per upstream.
  Authentication and MCP session headers pass through; the proxy does not
  refresh or issue credentials. Requests with an Origin header are rejected.
- Supports MCP JSON responses and SSE, including GET-stream list responses,
  session headers, reconnect event IDs, errors, and concurrent requests.
  HTTP connection headers are normalized for proxying. It requests identity
  encoding; compressed metadata responses are rejected. JSON request bodies,
  buffered metadata responses, and individual stream frames are limited to
  16 MiB. At most 4,096 discovery, diagnostic, and recognized waiting-call IDs
  are retained per wrapper. Pending replies and replayable SSE/GET results keep
  their correlation. Completed waiting-call JSON replies release their matching
  entry; a terminal SSE waiting reply releases it only after a matching result
  or error is parsed and no matching terminal event had a replay cursor. Session
  deletion or reuse of an ID for another method clears its entry. New
  discovery, diagnostic, or recognized waiting calls can receive HTTP 503 at
  the limit; restart the wrapper if the upstream does not delete sessions.
  Entries are not silently evicted.
- Tool-call response streams pass through without buffering the whole response.
  Metadata SSE is buffered one event at a time. Changed frames are reserialized;
  unrelated frames retain their bytes. No proxy tool-execution deadline is added.
- On Linux/WSL, the launcher owns the real Codex process group and local listener.
  On SIGINT/SIGTERM it signals the group and escalates after two seconds.
  Descendants are also stopped when their launcher exits. After stdin EOF it
  allows two seconds for graceful exit, then signals the child, then escalates
  after two more seconds. SIGKILL of the wrapper cannot run this cleanup.

The proxy writes fixed diagnostic event names to stderr once per process per
event. It never writes prompts, credentials, URLs, or wire payloads to its own
logs. Real Codex stderr is forwarded unchanged, so Codex's own diagnostics remain
subject to Codex's logging behavior.

`guidance_rewritten` and `mcp_endpoint_redirected` report that those operations
occurred. `upstream_guidance_changed` reports a difference even when an
override is disabled. The `unrecognized_*` warnings identify settings associated
with a changed field. They do not identify a particular sentence or log
the field contents.
`proxy_check_name_conflict` means the upstream now uses the reserved diagnostic
name; the proxy rejects that metadata response rather than shadowing its tool.
Inspect the version before relying on it.

