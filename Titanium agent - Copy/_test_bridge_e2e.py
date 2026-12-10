# SPDX-License-Identifier: GPL-3.0-or-later
# End-to-end test: boots the real bridge.py on a test port with the real
# config.json (primary server "pc" -> pc_mcp.py), then speaks the extension's
# WebSocket protocol: connect/ping/studio_status/list_tools/call_tool.
import json, os, subprocess, sys, time

import websockets.sync.client as wsclient

PORT = int(os.environ.get("ZS_TEST_PORT", "17699"))
HERE = os.path.dirname(os.path.abspath(__file__))
env = dict(os.environ, ZS_BRIDGE_PORT=str(PORT))

bridge = subprocess.Popen(
    [sys.executable, os.path.join(HERE, "bridge.py")],
    cwd=HERE, env=env,
    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    encoding="utf-8", errors="replace",
)

failures = []
def check(name, cond, extra=""):
    print(("PASS  " if cond else "FAIL  ") + name + ("" if cond else "  " + str(extra)[:500]))
    if not cond:
        failures.append(name)

def drain_bridge_log(lines):
    out = []
    t0 = time.time()
    while time.time() - t0 < 1.0:
        pass
    return out

try:
    # Wait for the bridge to boot (log shows "listening")
    t0 = time.time()
    ready = False
    while time.time() - t0 < 30:
        time.sleep(0.5)
        if bridge.poll() is not None:
            print("bridge exited early! log:")
            print(bridge.stdout.read() if bridge.stdout else "")
            sys.exit(1)
        # crude readiness: try connecting
        try:
            conn = wsclient.connect(f"ws://127.0.0.1:{PORT}", open_timeout=3)
            ready = True
            break
        except Exception:
            continue
    check("bridge came up and accepted a WebSocket", ready)

    def send(conn, obj):
        conn.send(json.dumps(obj))

    def recv_until(conn, want_type, want_id=None, timeout=40):
        t0 = time.time()
        while time.time() - t0 < timeout:
            try:
                raw = conn.recv(timeout=timeout)
            except Exception as e:
                return None
            msg = json.loads(raw)
            if msg.get("type") == want_type and (want_id is None or msg.get("id") == want_id):
                return msg
        return None

    # First frame: "connected" snapshot
    first = json.loads(conn.recv(timeout=15))
    check("connected snapshot", first.get("type") == "connected", first)
    servers = first.get("servers") or []
    check("primary server is 'pc'", any(s.get("id") == "pc" for s in servers), servers)
    tools = [t.get("name") for t in (first.get("tools") or [])]
    check("run_command advertised", "run_command" in tools, tools)
    check("status says usable (studio true)", first.get("studio") is True and first.get("studio_app") is True, first)

    # ping
    send(conn, {"type": "ping", "id": 100})
    r = recv_until(conn, "pong", 100)
    check("ping/pong", r is not None, r)

    # studio_status
    send(conn, {"type": "studio_status", "id": 101})
    r = recv_until(conn, "studio_status", 101)
    check("studio_status usable", r and r.get("studio") is True and r.get("mcp_alive") is True, r)

    # list_tools (forces refresh through the MCP server)
    send(conn, {"type": "list_tools", "id": 102})
    r = recv_until(conn, "tools", 102)
    tools = [t.get("name") for t in (r.get("tools") if r else [])]
    check("list_tools has pc tools", r and {"run_command", "read_file", "write_file", "list_dir", "ping"} <= set(tools), tools)

    # call_tool: run_command - THE core "AI controls my PC" path
    send(conn, {"type": "call_tool", "id": 103, "name": "run_command",
                "arguments": {"command": "echo e2e-pc-control-works"},
                "timeout": 30000})
    r = recv_until(conn, "tool_result", 103)
    check("run_command over WS works", r and r.get("ok") and "e2e-pc-control-works" in (r.get("text") or ""), r)

    # call_tool: list_dir
    send(conn, {"type": "call_tool", "id": 104, "name": "list_dir",
                "arguments": {"path": HERE}, "timeout": 30000})
    r = recv_until(conn, "tool_result", 104)
    check("list_dir over WS works", r and r.get("ok") and "bridge.py" in (r.get("text") or ""), r)

    # call_tool: write_file + read_file round trip on the real PC
    tf = os.path.join(HERE, "logs", "_e2e_test_file.txt")
    send(conn, {"type": "call_tool", "id": 105, "name": "write_file",
                "arguments": {"path": tf, "content": "written-by-ai-agent"}, "timeout": 30000})
    r = recv_until(conn, "tool_result", 105)
    check("write_file over WS works", r and r.get("ok"), r)
    send(conn, {"type": "call_tool", "id": 106, "name": "read_file",
                "arguments": {"path": tf}, "timeout": 30000})
    r = recv_until(conn, "tool_result", 106)
    check("read_file over WS returns content", r and r.get("ok") and "written-by-ai-agent" in (r.get("text") or ""), r)

    # call_tool: unknown tool -> structured error (never hangs)
    send(conn, {"type": "call_tool", "id": 107, "name": "does_not_exist",
                "arguments": {}, "timeout": 15000})
    r = recv_until(conn, "tool_result", 107)
    check("unknown tool returns error, not a hang", r and not r.get("ok") and "unknown tool" in (r.get("error") or ""), r)

    conn.close()
except Exception as e:
    import traceback; traceback.print_exc()
    failures.append(f"exception: {e}")
finally:
    bridge.terminate()
    try:
        out, _ = bridge.communicate(timeout=5)
        print("\n--- bridge log tail ---")
        print("\n".join(out.splitlines()[-12:]))
    except Exception:
        bridge.kill()

# cleanup
tf = os.path.join(HERE, "logs", "_e2e_test_file.txt")
try:
    os.remove(tf)
except OSError:
    pass

print()
print("RESULT:", "ALL PASS" if not failures else f"{len(failures)} FAILURES: {failures}")
sys.exit(1 if failures else 0)
