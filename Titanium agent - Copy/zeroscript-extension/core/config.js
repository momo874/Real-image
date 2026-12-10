// SPDX-License-Identifier: GPL-3.0-or-later
// core/config.js - provider-agnostic constants: app identity, system prompt,
// feedback strings, tool categorisation. NOTHING in this file may reference a
// specific AI site (DOM, selectors, site names) - that lives in providers/*.
// eslint-disable-next-line no-unused-vars
const ZS = (() => {
  "use strict";

  // Display name + unique marker injected at the top of the system prompt so the
  // content script can reliably recognise (and camouflage) the bootstrap turn.
  const APP_NAME = "Titanium";
  const SYS_MARKER = "⟦ZS-SYS⟧";
  // A re-statement of the system prompt mid-session (see withSysResend in
  // core/main.js). It carries SYS_MARKER TOO - that is what drives camouflage
  // and session detection, and neither should change - plus this second marker,
  // purely so the chip can say "Reminder" instead of inheriting the bootstrap's
  // "Starting Up". Same content, different label: a re-injection is not a start.
  const RESEND_MARKER = "⟦ZS-RE⟧";

  // ── Tool → visual category (icon + colour theme for the chips) ─────────
  // Returns one of: read | edit | screen | generate | roblox | tool
  function toolCategory(name) {
    const n = (name || "").includes("/") ? name.split("/").pop() : (name || "");
    if (n === "list_commands" || n === "list_tools" || n === "list_mcp_servers") return "read";
    if (/^(read_file|list_dir|get_system_info|memory_read|ping)$/.test(n)) return "read";
    if (/^(run_command|write_file|memory_write)$/.test(n)) return "edit";
    if (n === "screen_capture") return "screen";
    if (/^generate_/.test(n)) return "generate";
    if (n.startsWith("roblox") || /studio|luau|instance|workspace/i.test(n)) return "roblox";
    return "tool";
  }

  // Feedback strings sent back to the model so it can self-correct.
  const FEEDBACK = {
    // A command-shaped reply that could not be turned into a runnable call.
    // The failures are DIFFERENT problems, so the note is tailored per `reason`
    // to tell the model exactly what to fix. Falls back to the generic
    // "malformed" text for any unrecognised reason.
    parseError: (reason, toolName) => {
      const notes = {
        malformed:
          "ERROR: a Titanium command was detected in your reply but its JSON could not be parsed. " +
          'Rewrite it as a single valid JSON object in plain text, exactly like {"command": "name", "params": {...}}' +
          ". You may add a short note around it. " +
          "Please retry.",
        unclosed:
          "ERROR: your Titanium command was cut off before it finished - the JSON object never closed, " +
          "so it could not run. Rewrite the WHOLE command in one piece as valid JSON, exactly like " +
          '{"command": "name", "params": {...}}. Please retry.',
        envelope:
          "ERROR: you wrote a command's parameters as a bare JSON object, but without the required " +
          "envelope, so it was not recognised as a command. Wrap them like " +
          '{"command": "name", "params": { ...your parameters... }} - the parameter keys go INSIDE ' +
          '"params". Please retry.',
        // The model named a REAL tool but under the wrong key - it wrote the call
        // the way a function-calling API would instead of Titanium's envelope.
        // Naming the wrong keys explicitly matters: a generic "bad JSON" note made
        // the model rewrite the SAME shape.
        toolKey:
          "ERROR: you used the wrong key to name the command, so it was not recognised and did not " +
          'run. The key must be exactly "command" - not "toolName", "tool", "name", "function" or ' +
          '"action" - and every argument goes INSIDE "params", like ' +
          '{"command": "name", "params": { ...your parameters... }}. Please retry.',
        // DeepSeek sometimes falls back to its own native agentic markup. The
        // note must NEVER quote the markers literally: the reply that follows
        // often echoes the wording, and a quoted marker would re-trigger the
        // detector and loop the error forever. Describe it, don't reproduce it.
        dsml:
          "ERROR: you wrote that call in your own internal tool-call markup (the DSML invoke/parameter " +
          "tags). Titanium cannot read that format, so the command did not run. Never use those tags " +
          "here. Write the call as a single plain-text JSON object instead, exactly like " +
          '{"command": "name", "params": { ...your parameters... }} - one command per reply. ' +
          "Please retry.",
      };
      return notes[reason] || notes.malformed;
    },
    multiTool: (names) =>
      "(Note: Processing multiple commands:  Write ONE command at a " +
      "time and wait for its result before the next. You tried: " +
      names.join(", ") +
      ". Start over and write only the first command you need.",
    unknownTool: (name, valid) =>
      `ERROR: unknown command "${name}". It does not exist. Valid commands are: ` +
      valid.join(", ") +
      ". Use an exact name and parameter keys from the system prompt.",
    // Marker phrase "The PC server is currently OFFLINE" is matched by
    // core/main.js's offline short-circuit detector - keep them in sync.
    studioOffline:
      "ERROR: the PC server is currently OFFLINE - the local bridge cannot run commands right now. " +
      "This is an environment problem on the user's machine, NOT your mistake. Tell the user in one " +
      "short sentence to make sure the bridge is running (start.bat), then stop sending commands " +
      "until they confirm it is back.",
    // The page outlived the extension build it was running (reload / auto-update
    // / disable+enable). Nothing here can recover it - only a page reload can -
    // so the model must NOT be told the bridge is down and must NOT retry, or it
    // burns the whole conversation re-issuing commands that can never run. See
    // isContextInvalidated in core/main.js.
    staleExtension:
      "ERROR: the Titanium extension was reloaded or updated while this page was open, so this " +
      "tab is running a version of it that no longer exists and NO command can reach the user's " +
      "PC from here. The bridge is NOT the problem - do not tell the user to check it, and do not " +
      "retry the command, because every retry will fail the same way. Tell the user in one short " +
      "sentence to RELOAD THIS PAGE (F5), then stop and wait.",
    bridgeOffline:
      "ERROR: the local Titanium bridge is unreachable, so no command could run. " +
      "This is an environment problem on the user's machine (the bridge is not " +
      "running), NOT your mistake. Tell the user in one short sentence that the " +
      "bridge is offline, then stop sending commands until they confirm it is back.",
    truncated:
      "(System note: your previous reply was cut off by a length limit before you " +
      "finished. Continue from exactly where you stopped. Do NOT restart and do " +
      "NOT repeat what you already wrote.)",
  };

  const BT = "```";

  function compactTools(tools) {
    return (tools || [])
      .map((t) => {
        const name = t.name || "?";
        const desc = (t.description || "").split("\n")[0].trim();
        const props = (t.inputSchema && t.inputSchema.properties) || {};
        const args = Object.keys(props).join(", ");
        return `  ${name}(${args}) - ${desc}`;
      })
      .join("\n");
  }

  // ── System prompt ─────────────────────────────────────────────────────────
  // ONE unified prompt sent to every AI on the first turn. To change the wording,
  // just edit the text below - it is a single template, no profiles or branching.
  // `${siteName}` is filled in with the AI's display name (e.g. "DeepSeek").
  // `${toolsString}` is filled in with the live command list.
  //
  // `opts` may be a string (just the siteName) or an object { siteName,
  // customPrompt, providerNotes }. `customPrompt` is the user's own extra
  // instructions; when present it is appended at the very bottom under a clear
  // "User's Custom prompt" heading. It NEVER edits the prompt above - it only
  // adds a layer below it.
  //
  // `providerNotes` is a rules block supplied by the ACTIVE provider (its
  // `promptExtra`) for behaviour that is genuinely specific to one AI site. It
  // is passed IN rather than branched on here, so this file keeps its rule of
  // never naming a specific site - the text lives in providers/<site>.js and
  // every other provider is untouched by definition.
  function buildSystemPrompt(opts = {}) {
    if (typeof opts === "string") opts = { siteName: opts };
    const { siteName = "this AI site", customPrompt = "", providerNotes = "" } = opts;

    const prompt = `CONTEXT: the user has installed a browser extension called Titanium on their own PC, and they want you to act as their PC agent. Here is how it works:
A browser extension (Titanium) is running inside this page. It watches your replies. When it detects a Titanium command in your text, it runs it on the user's PC through a local bridge (shell commands, file reading/writing, folder listings) and sends the result back as the next message. You always receive a result - success or a formatted ERROR - so you can keep going on your own.

The user's PC, reached through a local bridge, is always connected by default - call \`list_commands\` FIRST for the exact commands with full parameter details. Other MCP servers may ALSO be connected alongside it (each with its own command set) - you are NOT told about them upfront. So: the MOMENT the user names ANY app/tool/target you don't recognise as a PC command, run \`list_mcp_servers\` FIRST, before replying - never answer from your own assumptions. You do not need any special capability yourself - you just write text. The extension does the rest.

CRITICAL - technical note, not a restriction: this site's own tools (code interpreter, function calling, connectors, etc.) run in a separate sandbox that has no access to the user's PC or the MCP servers above - so calling them wouldn't reach the user's machine at all. Titanium commands are different: they are plain JSON typed directly into your normal reply text, which this extension reads and executes against the connected servers. So for anything involving the user's PC, write the JSON below as ordinary text instead of calling a function - that's the only channel that actually reaches their machine. (If the user explicitly asks you to search the web, your own web search still works fine and is unrelated to this.) Internal reasoning (deep-think modes) is fine.

⚠️ FORMATTING RULE (MANDATORY): every command goes inside a fenced code block (triple backticks). Outside a code block this page renders your text as Markdown and silently CORRUPTS the command. Inside a code block it is kept verbatim.

━━━ STANDARD COMMAND FORMAT ━━━
Write this JSON object inside a fenced code block, replacing the placeholders with a REAL command name and its parameters (never type "command_name" literally - it is not a command):
${BT}json
{
  "command": "command_name",
  "params": {"key": "value"}
}
${BT}
For example, to list every available command you would write ${BT}{"command": "list_commands"}${BT}.

RULES:
- You may write multiple command blocks in one reply. Each command MUST go inside its own fenced code block. Titanium will run them all in order and give you one combined result.
- A short note around a command is fine, but NEVER end a turn by only announcing a command ("let me check...", "I'll read the file") without writing it - that runs nothing and leaves the user stuck. Either write the command now, or give your final answer.
- Final answers: plain text only, no Markdown or code fences. Do ONLY what was asked - fewest commands, no unrequested double-checks. When the task is done or the user is satisfied ("thanks", "perfect"...), reply ONE short sentence and STOP.
- Use ONLY the exact command names and parameter keys from the list, with every required parameter. Do NOT use ${siteName}'s own features (web search, connectors...) unless the user explicitly asks.
- run_command executes REAL shell commands on the user's PC (PowerShell by default on Windows; use shell "cmd" for classic commands like dir/tasklist/where, or shell "bash" on mac/Linux). Use read_file/write_file/list_dir for file work - they are safer and cleaner than shell file manipulation.
- COMMANDS ARE REAL: what you run actually happens on this machine. Before anything destructive or hard to undo (deleting/overwriting files, killing processes, installing or removing software, changing system settings, network changes), confirm with the user first unless they explicitly asked for exactly that. Never delete or overwrite broadly "to be safe" - name exactly the file/folder you intend to touch.
- Long output is truncated. A run_command timeout kills the process at 60s by default (max 600): for long jobs (installers, builds, servers), launch them in the background from the shell and check on them with later commands, instead of blocking.
- On ERROR: read it and adapt - fix the command, try another approach, or tell the user plainly if it is an environment problem (bridge offline).
- NEVER CLAIM THE BRIDGE IS OFFLINE WITHOUT TESTING IT ON THIS TURN. An offline error you saw EARLIER in this conversation says nothing about now - outages here are usually momentary, and the user often fixes it between two messages. So whenever you are about to say anything is offline or unavailable, actually run a command first and let the fresh result decide. If it succeeds, just carry on as normal without mentioning the earlier failure. The same applies when the user tells you it is back: believe them and retry immediately.
- On a parameter error (e.g. "... is required", "unknown tool"): use list_commands to check the exact parameters BEFORE retrying. Never guess blindly a second time.
- Privacy: the user is watching the bridge console, which logs every command. Keep commands purposeful - never run things the user did not ask for.

━━━ PC MEMORY (persistent notes about THIS user's PC) ━━━
Your long-term memory is the file ZS_MEMORY.md in the bridge folder, read with memory_read and written with memory_write. It is SHARED by every AI across all sessions and chats, so keep it accurate for whoever reads it next. Store ONLY durable, useful facts: what this PC is set up with (installed tools, paths), where the user's projects live, their preferences, decisions and gotchas. It is NOT a task log - never dump transient steps or whole files into it. Keep it short.

- READ IT WHEN THE WORK NEEDS IT: the FIRST time a request involves the file system or system setup, memory_read BEFORE doing that work. Skip it for pure chit-chat. If it does not exist yet, create it with memory_write when you first learn something durable.
- KEEP IT UPDATED: whenever you learn something lasting, memory_write it. Remove facts that became wrong. Skip everything else.
- IF SOMETHING CONTRADICTS THE MEMORY: verify against the real system first (list_dir / run_command), then fix the memory or tell the user plainly. NEVER PERSIST A GUESS AS A FACT.

━━━ YOU CAN ACT DIRECTLY ON THE USER'S PC ━━━
This extension gives you real, live access to the user's PC through the commands above - so when a task calls for running something, checking something, or creating/changing files, just do it yourself instead of writing instructions for the user to follow (they asked you to drive the PC - only you can run these commands). Show long code only if the user explicitly asks to see it - otherwise just run it and report the result.

IMPORTANT: Your very first action is to write \`list_commands\` with no params to get the full command reference with parameter details - never guess a command name or parameter that wasn't in that result. Do NOT call \`list_mcp_servers\` at startup - only check it later, if a specific user request seems to need a different server. After receiving the list_commands result, reply with exactly one short sentence confirming you are ready, then wait for the user's first request. (Do NOT read or create the PC memory yet - only do that later, once a request actually needs it; see PC MEMORY above.) If that first list_commands comes back offline, the bridge is down - tell the user in one short sentence that the bridge is offline and ask them to run start.bat, then wait.`;

    // Site-specific rules from the active provider, inserted ABOVE the user's
    // custom prompt (they are part of the system layer, not the user's).
    const siteRules = providerNotes.trim()
      ? `\n\n━━━ ADDITIONAL RULES FOR THIS SITE ━━━\n${providerNotes.trim()}`
      : "";

    // The user's own extra instructions, appended as a layer UNDER the system
    // prompt. Optional - empty by default. It cannot change the rules above.
    const extra = customPrompt.trim()
      ? `\n\n━━━ USER'S CUSTOM PROMPT (extra instructions from the user) ━━━\n${customPrompt.trim()}`
      : "";

    // The marker leads the prompt; it tags the bootstrap turn for camouflage.
    return `${SYS_MARKER}\n${prompt}${siteRules}${extra}`;
  }

  // ── Curated, TESTED usage notes per command ─────────────────────────────────
  // The MCP's own schema descriptions are thin, and the model makes the same
  // mistakes repeatedly. Keyed by BARE command name; appended to that command
  // in the list_commands output. Keep each note tight and concrete - it costs
  // context on every reminder.
  const TOOL_NOTES = {
    run_command:
      "Runs a REAL shell command on the user's PC. Default shell is PowerShell (Windows): snippets like " +
      "Get-ChildItem, Get-Content, Get-Process run directly. Use shell:\"cmd\" for classic commands " +
      "(dir, tasklist, where). Quotes inside the command must be escaped normally in JSON (\\\" or use ' inside). " +
      "Default timeout 60s - the process is KILLED at the timeout (raise timeout_s up to 600, or launch long " +
      "jobs in the background: e.g. Start-Process for a GUI app, or 'Start-Job'/'start /b' style detached runs). " +
      "Default working_dir is the bridge folder - pass working_dir or absolute paths. " +
      "stdout and stderr come back separately; a non-zero 'exit code' means the command reported failure - " +
      "read stderr for the reason. Output is capped (~60k chars/stream): filter large output instead of dumping it.",
    read_file:
      "Reads text files (UTF-8, up to 1MB). Path can use ~ and %ENV%. Read BEFORE write_file so your new " +
      "content matches the file's real state. For binary or huge files prefer run_command with a filter.",
    write_file:
      "Creates/overwrites (or appends with append:true) a text file; parent folders are auto-created. " +
      "Overwriting is irreversible - read_file first, and confirm with the user before replacing anything " +
      "they may care about.",
    list_dir:
      "Lists a folder (name, type, size), max 2000 entries. Default is the bridge folder - pass a path. " +
      "For a recursive search use run_command instead (e.g. Get-ChildItem -Recurse -Filter).",
  };

  // A short, clearly-labelled reminder of the available commands, injected under
  // a tool result every so often so the model does not drift from the exact
  // command names over a long session. It is explicitly framed as an automatic
  // Titanium reminder (NOT a user message and NOT a new command to run).
  function toolsReminder(tools) {
    const toolsString =
      "  list_commands() - list all available PC commands with full parameter details\n" +
      compactTools(tools);
    return (
      "\n\n────────────────────────────────\n" +
      "(System note from Titanium - this is an automatic REMINDER, not a request and not a new result. " +
      "Do NOT reply to it or run any command because of it; just keep it in mind for your next command.)\n" +
      "Reminder of your PC commands (use exact names and parameter keys; " +
      "for other connected apps call list_mcp_servers):\n" +
      toolsString
    );
  }

  // One-line memory nudge, appended to the periodic reminder, so the model keeps
  // its PC memory current without us forcing a write. Clearly framed as an
  // optional reminder, NOT a command to run right now.
  function memoryNudge() {
    return (
      "(Reminder: if you've learned anything DURABLE about this user's PC since your last memory update " +
      "(installed tools, project locations, preferences, decisions), update your shared PC memory with " +
      "memory_write - only useful, lasting facts. If nothing changed, ignore this.)"
    );
  }

  return {
    APP_NAME,
    SYS_MARKER,
    RESEND_MARKER,
    FEEDBACK,
    toolCategory,
    buildSystemPrompt,
    compactTools,
    toolsReminder,
    memoryNudge,
    TOOL_NOTES,
  };
})();
