export const help = (version, server) => `tasknode ${version}: connect your coding agents to Task Node

Usage:
  tasknode connect [--agent claude,codex] [--scope local] [--yes] [--server URL]
  tasknode prompts-pair --device-id ID --code CODE  Verify the code from unlocked Docs
  tasknode prompts-mcp --device-file FILE  Run the local encrypted prompt MCP
  tasknode status        Show which account each agent is on
  tasknode disconnect    Remove Task Node from your agents and revoke their tokens

Several accounts on this computer (a profile is one GitHub account):
  tasknode profile add NAME        Add a profile. Approve it signed in as NAME
  tasknode run NAME codex          Start codex, claude or agy as that profile
  tasknode profile list            Show each profile's Task Node and GitHub account
  tasknode profile remove NAME     Remove it and revoke its token

Options:
  --agent LIST     Only these agents: claude, codex, hermes, pi, opencode, kilo, cursor, gemini
  --scope local    Claude Code only: connect this folder and leave the rest of the machine as is
  --yes, -y        Replace a connection to another account without asking
  --server URL     Task Node server (default ${server}, or $TASKNODE_URL)
  --no-browser     Print the sign-in link without opening a browser
  --status         Same as tasknode status
  --disconnect     Same as tasknode disconnect
  --help, --version`;
