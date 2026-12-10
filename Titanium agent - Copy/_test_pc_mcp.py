# SPDX-License-Identifier: GPL-3.0-or-later
# Test harness for pc_mcp.py: speaks the MCP stdio protocol exactly like the
# bridge does (initialize -> tools/list -> tools/call) and checks the results.
import json, os, subprocess, sys, tempfile, threading

PY = sys.executable
HERE = os.path.dirname(os.path.abspath(__file__))

proc = subprocess.Popen(
    [PY, os.path.join(HERE, "pc_mcp.py")],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    text=True, encoding="utf-8", errors="replace", cwd=HERE,
)

def send(msg):
    proc.stdin.write(json.dumps(msg) + "\n")
    proc.stdin.flush()

def recv(timeout=15):
    q = []

    def reader():
        for line in proc.stdout:
            line = line.strip()
            if line:
                q.append(json.loads(line))
                return

    t = threading.Thread(target=reader, daemon=True)
    t.start()
    t.join(timeout)
    return q[0] if q else None

failures = []

def check(name, cond, extra=""):
    print(("PASS  " if cond else "FAIL  ") + name + ("" if cond else "  " + str(extra)[:400]))
    if not cond:
        failures.append(name)

# 1. initialize
send({"jsonrpc": "2.0", "id": 1, "method": "initialize",
      "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                 "clientInfo": {"name": "test", "version": "0"}}})
r = recv()
check("initialize", r and "result" in r and r["result"]["serverInfo"]["name"] == "zeroscript-pc", r)

send({"jsonrpc": "2.0", "method": "notifications/initialized"})

# 2. tools/list
send({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
r = recv()
names = [t["name"] for t in (r["result"]["tools"] if r and "result" in r else [])]
check("tools/list has 8 tools", len(names) == 8, names)
check("tools/list includes run_command", "run_command" in names, names)

# 3. run_command (PowerShell echo)
send({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
      "params": {"name": "run_command", "arguments": {"command": "echo hello-from-pc"}}})
r = recv()
txt = r["result"]["content"][0]["text"] if r and "result" in r else ""
check("run_command echoes", "hello-from-pc" in txt and "exit code: 0" in txt, txt)

# 4. run_command with cwd param
send({"jsonrpc": "2.0", "id": 4, "method": "tools/call",
      "params": {"name": "run_command",
                 "arguments": {"command": "(Get-Location).Path", "working_dir": "%TEMP%"}}})
r = recv()
txt = r["result"]["content"][0]["text"] if r and "result" in r else ""
check("run_command working_dir", "exit code: 0" in txt and "Temp" in txt.replace("\\\\", "\\"), txt)

# 5. run_command failing command -> non-zero exit code reported (not an RPC error)
send({"jsonrpc": "2.0", "id": 5, "method": "tools/call",
      "params": {"name": "run_command",
                 "arguments": {"command": "Get-ChildItem 'C:\\definitely\\not\\a\\real\\path\\xyz'"}}})
r = recv()
txt = r["result"]["content"][0]["text"] if r and "result" in r else ""
check("run_command error surfaces stderr/exit code", "exit code:" in txt and ("stderr" in txt), txt)

# 6. cmd shell
send({"jsonrpc": "2.0", "id": 6, "method": "tools/call",
      "params": {"name": "run_command",
                 "arguments": {"command": "echo cmd-works", "shell": "cmd"}}})
r = recv()
txt = r["result"]["content"][0]["text"] if r and "result" in r else ""
check("run_command shell=cmd", "cmd-works" in txt, txt)

# 7. write_file / read_file round-trip
tmpf = os.path.join(tempfile.gettempdir(), "zs_pc_mcp_test.txt")
if os.path.exists(tmpf):
    os.remove(tmpf)
send({"jsonrpc": "2.0", "id": 7, "method": "tools/call",
      "params": {"name": "write_file",
                 "arguments": {"path": tmpf, "content": "line-one\nline-two"}}})
r = recv()
ok7 = r and "result" in r
send({"jsonrpc": "2.0", "id": 8, "method": "tools/call",
      "params": {"name": "read_file", "arguments": {"path": tmpf}}})
r = recv()
txt = r["result"]["content"][0]["text"] if r and "result" in r else ""
check("write_file then read_file", ok7 and "line-one" in txt and "line-two" in txt, txt)

# 8. list_dir
send({"jsonrpc": "2.0", "id": 9, "method": "tools/call",
      "params": {"name": "list_dir", "arguments": {"path": HERE}}})
r = recv()
txt = r["result"]["content"][0]["text"] if r and "result" in r else ""
check("list_dir shows bridge.py", "bridge.py" in txt and "pc_mcp.py" in txt, txt[:200])

# 9. get_system_info
send({"jsonrpc": "2.0", "id": 10, "method": "tools/call",
      "params": {"name": "get_system_info", "arguments": {}}})
r = recv()
txt = r["result"]["content"][0]["text"] if r and "result" in r else ""
check("get_system_info", "OS:" in txt and "bridge folder:" in txt, txt[:200])

# 10. ping (the bridge's health probe)
send({"jsonrpc": "2.0", "id": 11, "method": "tools/call",
      "params": {"name": "ping", "arguments": {}}})
r = recv()
txt = r["result"]["content"][0]["text"] if r and "result" in r else ""
check("ping returns pong", "pong" in txt, txt)

# 11. unknown tool -> JSON-RPC error
send({"jsonrpc": "2.0", "id": 12, "method": "tools/call",
      "params": {"name": "execute_luau", "arguments": {}}})
r = recv()
check("unknown tool errors", r and "error" in r, r)

# 12. timeout kill (sleep 10 with 2s timeout)
send({"jsonrpc": "2.0", "id": 13, "method": "tools/call",
      "params": {"name": "run_command",
                 "arguments": {"command": "Start-Sleep -Seconds 10", "timeout_s": 2}}})
r = recv()
txt = r["result"]["content"][0]["text"] if r and "result" in r else ""
check("timeout kills command", "TIMEOUT" in txt, txt)

try:
    proc.stdin.close()
    proc.wait(timeout=5)
except Exception:
    proc.kill()

print()
print("RESULT:", "ALL PASS" if not failures else f"{len(failures)} FAILURES: {failures}")
sys.exit(1 if failures else 0)
