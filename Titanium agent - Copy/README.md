# Titanium - Free AI Agent for Your PC

<p align="center"><img src="assets/banner.png" width="820" alt="Titanium - free AI PC agent"></p>

[![Latest release](https://img.shields.io/github/v/release/TitaniumAgent/Titanium-Agent?label=Download&logo=github&logoColor=white)](https://github.com/TitaniumAgent/Titanium-Agent/releases/latest) [![Total downloads](https://img.shields.io/github/downloads/TitaniumAgent/Titanium-Agent/total?color=success&label=downloads)](https://github.com/TitaniumAgent/Titanium-Agent/releases/latest) [![Discussions](https://img.shields.io/badge/ask--questions--here-Discussions-8957E5?logo=github)](https://github.com/TitaniumAgent/Titanium-Agent/discussions)


![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey)
![License](https://img.shields.io/badge/license-GPL--3.0-blue)

**Titanium** is a free browser extension that turns ChatGPT, DeepSeek, Gemini, Kimi, GLM, Qwen, Arena, Meta AI or SureThing into an agent that controls **your PC**.
Run shell commands, read and write files, list folders and inspect your system - all from a normal AI chat. No API key, no terminal, no coding needed.

> Forked from Titanium Agent 1.5.5, which drove Roblox Studio. This build (1.6.0) drives the PC itself instead.

Ten AI providers are supported: **DeepSeek** (chat.deepseek.com, recommended), **ChatGPT** (chatgpt.com), **Google Gemini** (gemini.google.com), **Kimi** (kimi.ai, Moonshot AI), **GLM** (chat.z.ai, Z.ai), **Qwen** (chat.qwen.ai), **Arena** (arena.ai, a multi-model playground), **Meta AI** (meta.ai), **AIHubMix** (playground.aihubmix.com) and **SureThing** (app.surething.io, auto-detected; see the extension README for selector overrides). DeepSeek is the recommended provider. Gemini and Kimi can be unstable: Gemini tends to stop using the commands in long sessions, and Kimi sometimes uses its own native tools instead. On Arena, use **Direct** mode.

## How it works

```
AI chat (ChatGPT / DeepSeek / Gemini / Kimi / GLM / Qwen / Arena / Meta AI / AIHubMix / SureThing, in your browser) -> Titanium Extension -> Bridge (your PC) -> your PC
```

The extension runs inside the chat page. When you type a request, the AI writes commands that the extension sends to the Bridge running on your PC, which executes them through a local MCP server (`pc_mcp.py`).

## Setup

### 1. Install the extension

- Go to `edge://extensions` (Edge) or `chrome://extensions` (Chrome)
- Enable **Developer mode** (top right toggle)
- Click **Load unpacked**
- Select the `zeroscript-extension` folder

### 2. Run the Bridge

- **Windows:** double-click `start.bat`. The first time it installs Python and the `websockets` library automatically if needed.
- **macOS:** double-click `MacOS_Start.command`.

A small window opens - that means the Bridge is running. **Keep it open** (minimize it) while you use the agent.

### 3. Start a session

Go to https://chat.deepseek.com (recommended), https://chatgpt.com, https://gemini.google.com, https://www.kimi.ai, https://chat.z.ai, https://chat.qwen.ai, https://arena.ai or https://www.meta.ai and open a **new, empty** chat. The Titanium bar appears above the input box. Click **Start PC agent**. Type what you want done.

## What the AI can do on your PC

- **Run shell commands** - PowerShell (or cmd) on Windows, bash on macOS/Linux, with stdout/stderr, exit codes and timeouts
- **Read, write and append files** (it reads before it overwrites)
- **List folders** and inspect the system (OS, user, paths)
- **Remember your setup across sessions** - persistent notes in `ZS_MEMORY.md`
- Anything else you connect as an addon MCP server (Blender, etc. - add it from the Ã¢â€¹Â¯ menu)

## Commands

| Command | What it does |
|---|---|
| `run_command` | Run a real shell command (`command`, `shell`, `timeout_s`, `working_dir`) |
| `read_file` | Read a text file (`path`, `max_bytes`) |
| `write_file` | Create/overwrite/append a file (`path`, `content`, `append`) |
| `list_dir` | List a folder (`path`) |
| `get_system_info` | OS, user, home, bridge folder |
| `memory_read` / `memory_write` | Persistent notes (`content`, `append`) |
| `list_commands` / `list_mcp_servers` | Discovery (handled by the extension) |

## Testing

Self-tests are included:

```
python _test_pc_mcp.py      # tests the PC MCP server over its stdio protocol
python _test_bridge_e2e.py  # boots the real bridge and drives it over WebSocket
```

## Panel status

| Dot | Meaning |
|-----|---------|
| Green | Bridge + PC server ready |
| Yellow | Bridge OK but the PC server is starting / not responding - hover the dot for the exact reason |
| Grey | Bridge offline - run start.bat (Windows) or MacOS_Start.command (macOS) |

## Ã¢Å¡Â Ã¯Â¸Â Read this before you use it

The AI in the chat **really controls your PC** with your own user permissions: it can run commands, change and delete files, and start programs. Only start a session when you intend to, watch what it does (every command is printed in the bridge console and logged to `logs/bridge_debug.log`), and stop the agent (Ã¢â€“Â  Stop) if it does something you didn't ask for. The bridge only accepts connections from your own machine (`127.0.0.1`) - but the AI site you started the session on is the one issuing the commands, so treat its suggestions with the same care you would your own terminal.

## Requirements

- Windows or macOS
- Microsoft Edge or Chrome
- Python 3.9+ (installed automatically on Windows, or install it yourself on macOS - see [python.org/downloads](https://www.python.org/downloads/))

---

Based on [Titanium Agent](https://github.com/sebattfg/ZeroScript-Free) by [sebattfg](https://github.com/sebattfg) (GPL-3.0). Roblox Studio support was replaced with the local PC server in this fork.

## Credits

Made by **Titanium** - stidzo on Discord.

