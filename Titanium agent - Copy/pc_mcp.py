# SPDX-License-Identifier: GPL-3.0-or-later
# pc_mcp.py
# ──────────────────────────────────────────────────────────────────────────
#  ZeroScript PC control server (MCP over stdio).
#
#  Replaces the Roblox Studio MCP server as the PRIMARY server: instead of
#  driving Studio, it gives the AI direct access to the PC the bridge runs on:
#    - run_command   : run a real shell command (PowerShell / cmd / bash)
#    - read_file     : read a text file
#    - write_file    : create/overwrite/append a file
#    - list_dir      : list a folder
#    - get_system_info : basic facts (OS, user, home, cwd)
#    - memory_read / memory_write : persistent notes (ZS_MEMORY.md)
#    - ping          : trivial health probe (used by the bridge status dot)
#
#  Protocol: JSON-RPC 2.0, one message per line on stdin/stdout (the same
#  stdio transport the bridge uses for every MCP server). stdout is STRICTLY
#  protocol messages - everything else (logs, errors) goes to stderr.
#
#  SECURITY: anything the connected AI writes as a command runs with the
#  permissions of the user who launched start.bat, on this machine. The
#  bridge only ever listens on 127.0.0.1, so only the local browser can talk
#  to it - but the AI sites you use ARE the ones issuing the commands. Only
#  run the bridge while you are actively watching the session.
# ──────────────────────────────────────────────────────────────────────────
import json
import os
import platform
import subprocess
import sys
import time

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

SERVER_NAME = "zeroscript-pc"
SERVER_VERSION = "1.0.0"
HERE = os.path.dirname(os.path.abspath(__file__))
MEMORY_FILE = os.path.join(HERE, "ZS_MEMORY.md")

# Per-stream output cap: tool results are fed back into the AI chat, and a
# runaway command (dir /s, cat a huge file) would otherwise blow the whole
# context. ~60k chars each is roughly the size the extension is happy with.
MAX_OUTPUT = 60000
MAX_FILE_BYTES = 1_000_000
DEFAULT_TIMEOUT_S = 60
MAX_TIMEOUT_S = 600

IS_WIN = sys.platform == "win32"
DEFAULT_SHELL = "powershell" if IS_WIN else "bash"


def _log(msg):
    """stderr only - stdout carries the JSON-RPC protocol."""
    try:
        sys.stderr.write(f"[{SERVER_NAME}] {msg}\n")
        sys.stderr.flush()
    except Exception:
        pass


def _truncate(text, label):
    if len(text) <= MAX_OUTPUT:
        return text
    return (text[:MAX_OUTPUT]
            + f"\n... [{label} truncated at {MAX_OUTPUT} characters; "
              "narrow the command (filter/grep/head) or write output to a file and read it in chunks]")


def _resolve_path(p):
    return os.path.abspath(os.path.expandvars(os.path.expanduser(str(p))))


# ── tool implementations ──────────────────────────────────────────────────

def run_command(command, shell=None, timeout_s=None, working_dir=None):
    if not command or not str(command).strip():
        raise ValueError("command is required")
    shell = (shell or DEFAULT_SHELL).lower()
    timeout_s = DEFAULT_TIMEOUT_S if timeout_s in (None, "") else max(1, min(float(timeout_s), MAX_TIMEOUT_S))
    if shell in ("powershell", "pwsh", "ps"):
        exe = "pwsh" if shell == "pwsh" else "powershell"
        cmd = [exe, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
               "-Command", str(command)]
    elif shell == "cmd":
        cmd = ["cmd.exe", "/d", "/s", "/c", str(command)]
    elif shell == "bash":
        cmd = ["bash", "-lc", str(command)]
    elif shell == "sh":
        cmd = ["sh", "-c", str(command)]
    else:
        raise ValueError(f"unknown shell '{shell}' (use powershell, cmd, bash or sh)")

    cwd = _resolve_path(working_dir) if working_dir else HERE
    if not os.path.isdir(cwd):
        raise ValueError(f"working_dir does not exist: {cwd}")

    _log(f"run_command ({shell}, timeout={timeout_s:.0f}s, cwd={cwd}): {str(command)[:200]}")
    t0 = time.monotonic()
    timed_out = False
    try:
        proc = subprocess.run(
            cmd, cwd=cwd, capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=timeout_s,
        )
        code, out, err = proc.returncode, proc.stdout or "", proc.stderr or ""
    except subprocess.TimeoutExpired as e:
        timed_out = True
        code = None
        out = e.stdout or ""
        err = e.stderr or ""
        if isinstance(out, bytes):
            out = out.decode("utf-8", errors="replace")
        if isinstance(err, bytes):
            err = err.decode("utf-8", errors="replace")
    elapsed = time.monotonic() - t0
    _log(f"run_command finished in {elapsed:.1f}s exit={code}")

    head = f"exit code: {'TIMEOUT after %.0fs (process killed)' % timeout_s if timed_out else code}"
    head += f"   [shell: {shell} | cwd: {cwd} | {elapsed:.1f}s]"
    if timed_out:
        head += ("\nNOTE: the command hit the timeout and was killed. For long jobs, launch them in the "
                 "background from the shell (e.g. Start-Process on Windows) and check on them later, "
                 "or raise timeout_s (max 600).")
    body = [head]
    if out.strip():
        body.append("--- stdout ---\n" + _truncate(out.strip(), "stdout"))
    else:
        body.append("--- stdout --- (empty)")
    if err.strip():
        body.append("--- stderr ---\n" + _truncate(err.strip(), "stderr"))
    return "\n".join(body)


def read_file(path, max_bytes=None):
    if not path:
        raise ValueError("path is required")
    p = _resolve_path(path)
    limit = MAX_FILE_BYTES if max_bytes in (None, "") else min(int(max_bytes), MAX_FILE_BYTES)
    size = os.path.getsize(p) if os.path.exists(p) else None
    with open(p, "rb") as f:
        data = f.read(limit)
    text = data.decode("utf-8", errors="replace")
    note = ""
    if size is not None and size > limit:
        note = f"\n... [file is {size} bytes - showing first {limit}. Use read_file with a larger max_bytes, or run_command to read specific lines]"
    return f"{p} ({size if size is not None else '?'} bytes)\n{'-' * 40}\n{text}{note}"


def write_file(path, content, append=False):
    if not path:
        raise ValueError("path is required")
    p = _resolve_path(path)
    parent = os.path.dirname(p)
    if parent:
        os.makedirs(parent, exist_ok=True)
    mode = "a" if append else "w"
    data = "" if content is None else str(content)
    with open(p, mode, encoding="utf-8") as f:
        f.write(data)
    verb = "appended to" if append else "wrote"
    return f"{verb} {p} ({len(data)} chars). New size: {os.path.getsize(p)} bytes."


def list_dir(path="."):
    p = _resolve_path(path)
    if not os.path.isdir(p):
        raise ValueError(f"not a directory: {p}")
    entries = sorted(os.listdir(p), key=lambda n: (not os.path.isdir(os.path.join(p, n)), n.lower()))
    lines = [f"{p}  ({len(entries)} entries)"]
    shown = 0
    for name in entries:
        full = os.path.join(p, name)
        try:
            if os.path.isdir(full):
                lines.append(f"[DIR]  {name}")
            else:
                lines.append(f"      {name}  ({os.path.getsize(full)} bytes)")
        except OSError:
            lines.append(f"      {name}  (unreadable)")
        shown += 1
        if shown >= 2000:
            lines.append(f"... [truncated at 2000 entries; {len(entries) - shown} more]")
            break
    return "\n".join(lines)


def get_system_info():
    uname = platform.uname()
    home = os.path.expanduser("~")
    info = [
        f"OS:            {uname.system} {uname.release} ({uname.version})",
        f"machine:       {uname.machine} | python: {platform.python_version()}",
        f"user:          {uname.node} / {os.environ.get('USERNAME') or os.environ.get('USER', '?')}",
        f"home:          {home}",
        f"bridge folder: {HERE}  (default working_dir for run_command)",
        f"memory file:   {MEMORY_FILE}",
        f"local time:    {time.strftime('%Y-%m-%d %H:%M:%S')}",
    ]
    return "\n".join(info)


def memory_read():
    if not os.path.exists(MEMORY_FILE):
        return f"(no memory file yet at {MEMORY_FILE} - create it with memory_write when you learn something durable)"
    with open(MEMORY_FILE, "r", encoding="utf-8", errors="replace") as f:
        return f.read() or "(memory file is empty)"


def memory_write(content, append=False):
    data = "" if content is None else str(content)
    mode = "a" if append else "w"
    if mode == "a" and data and not data.startswith("\n") and os.path.exists(MEMORY_FILE) \
            and os.path.getsize(MEMORY_FILE) > 0:
        data = "\n" + data
    with open(MEMORY_FILE, mode, encoding="utf-8") as f:
        f.write(data)
    return f"memory {'appended' if append else 'written'}: {MEMORY_FILE} ({os.path.getsize(MEMORY_FILE)} bytes)"


def ping():
    return "pong - PC server alive"


TOOL_FUNCS = {
    "run_command": run_command,
    "read_file": read_file,
    "write_file": write_file,
    "list_dir": list_dir,
    "get_system_info": get_system_info,
    "memory_read": memory_read,
    "memory_write": memory_write,
    "ping": ping,
}


def _schema(properties, required=None):
    return {"type": "object", "properties": properties,
            "required": required or []}


TOOLS = [
    {
        "name": "run_command",
        "description": (
            "Run a shell command on the user's PC and get its full output. "
            "shell=powershell (default on Windows) runs a PowerShell snippet; shell=cmd runs a cmd.exe "
            "command like dir / tasklist / where; shell=bash/sh on mac/Linux. "
            "Commands run in the bridge folder by default - pass working_dir or use absolute paths. "
            "Timeout is 60s by default (max 600); long jobs must be launched in the background "
            "(e.g. Start-Process notepad.exe on Windows) instead of blocking. "
            "stdout and stderr are returned separately, capped at ~60k chars each."
        ),
        "inputSchema": _schema({
            "command": {"type": "string", "description": "The shell command / PowerShell snippet to run."},
            "shell": {"type": "string", "enum": ["powershell", "cmd", "bash", "sh", "pwsh"],
                      "description": "Which shell. Default: powershell on Windows, bash elsewhere."},
            "timeout_s": {"type": "number",
                          "description": "Seconds before the command is killed (1-600, default 60)."},
            "working_dir": {"type": "string",
                            "description": "Folder to run the command in (default: the bridge folder)."},
        }, ["command"]),
    },
    {
        "name": "read_file",
        "description": "Read a text file from the PC. Returns up to max_bytes (default 1MB) with the "
                       "absolute path and file size. Read a file BEFORE write_file so an edit matches its current content.",
        "inputSchema": _schema({
            "path": {"type": "string", "description": "File path (absolute recommended; ~ and %VAR% expand)."},
            "max_bytes": {"type": "number", "description": "Max bytes to return (default 1000000)."},
        }, ["path"]),
    },
    {
        "name": "write_file",
        "description": "Create or overwrite a text file on the PC (parent folders are created automatically). "
                       "append=true adds to the end instead of replacing. WARNING: overwriting is irreversible - "
                       "read_file first, and confirm with the user before deleting or replacing anything they care about.",
        "inputSchema": _schema({
            "path": {"type": "string", "description": "File path to write."},
            "content": {"type": "string", "description": "Full text content to write (UTF-8)."},
            "append": {"type": "boolean", "description": "true = append instead of overwrite (default false)."},
        }, ["path", "content"]),
    },
    {
        "name": "list_dir",
        "description": "List a folder's contents with types and sizes (max 2000 entries). Default folder: the bridge folder.",
        "inputSchema": _schema({
            "path": {"type": "string", "description": "Folder path (default '.')."},
        }),
    },
    {
        "name": "get_system_info",
        "description": "Basic facts about this PC: OS, user, home folder, the bridge folder (run_command's default "
                       "working directory) and the memory file location. Call once when you need orientation; "
                       "no need to repeat it.",
        "inputSchema": _schema({}),
    },
    {
        "name": "memory_read",
        "description": "Read your persistent memory notes (ZS_MEMORY.md in the bridge folder) - durable facts about "
                       "this user's PC, projects and preferences. Read before file/system work in a new session.",
        "inputSchema": _schema({}),
    },
    {
        "name": "memory_write",
        "description": "Write (or append=true) your persistent memory notes - ONLY durable facts (what this PC is set "
                       "up with, project locations, user preferences), never transient task logs.",
        "inputSchema": _schema({
            "content": {"type": "string", "description": "The full memory text (overwrite) or the note to append."},
            "append": {"type": "boolean", "description": "true = append instead of overwrite (default false)."},
        }, ["content"]),
    },
    {
        "name": "ping",
        "description": "Health probe. Returns 'pong'. No side effects.",
        "inputSchema": _schema({}),
    },
]


# ── JSON-RPC dispatch ─────────────────────────────────────────────────────

def _send(msg):
    sys.stdout.write(json.dumps(msg, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _result(rid, result):
    _send({"jsonrpc": "2.0", "id": rid, "result": result})


def _error(rid, code, message):
    _send({"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}})


def _handle(msg):
    method = msg.get("method")
    rid = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        _result(rid, {
            "protocolVersion": params.get("protocolVersion", "2024-11-05"),
            "capabilities": {"tools": {}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
        })
    elif method == "notifications/initialized":
        pass  # notification - no response
    elif method == "ping":
        _result(rid, {})
    elif method == "tools/list":
        _result(rid, {"tools": TOOLS})
    elif method == "tools/call":
        name = params.get("name", "")
        args = params.get("arguments") or {}
        fn = TOOL_FUNCS.get(name)
        if fn is None:
            _error(rid, -32602, f"unknown tool '{name}'")
            return
        try:
            text = fn(**args)
        except TypeError as e:
            _error(rid, -32602, f"bad arguments for '{name}': {e}")
            return
        except Exception as e:
            _error(rid, -32000, f"{type(e).__name__}: {e}")
            return
        _result(rid, {"content": [{"type": "text", "text": str(text)}]})
    elif rid is not None:
        _error(rid, -32601, f"method not found: {method}")


def main():
    _log(f"starting v{SERVER_VERSION} (shell={DEFAULT_SHELL}, cwd={HERE})")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            _log(f"ignoring non-JSON line: {line[:120]}")
            continue
        try:
            _handle(msg)
        except Exception as e:
            rid = msg.get("id") if isinstance(msg, dict) else None
            _log(f"handler error: {e}")
            if rid is not None:
                _error(rid, -32603, f"internal error: {e}")
    _log("stdin closed - exiting")


if __name__ == "__main__":
    main()
