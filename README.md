# memoria-agent

Gives Claude Code, Cursor and Claude Desktop a long-term memory using
[Memoria](https://www.memoriaagent.site/docs).

```
npx memoria-agent init
```

## What it does

- **Claude Code**: adds two hooks to your user settings (`~/.claude/settings.json`):
  - when a session starts, it calls Memoria's `start_context` once and adds a short digest of your
    most important memories for the project: active signed policies first, then memories that
    helped before, high-confidence facts, recent decisions and memories shared with you. The digest
    tells the agent not to call `start_context` again, and to use `find_memory` later, only when it
    needs something specific;
  - when a session ends, it saves a short summary of the session as a private memory
    (topic `project/<folder-name>`).
  - **Separate memory per project:** recall and session saves use a Memoria project named
    after the git repo (or the folder, outside a repo), e.g. `my-app`, so each project's
    memories stay apart. Memories saved before this stay in the `default` project and are
    still found. Set `MEMORIA_PROJECT`, or a `"project"` field in `~/.memoria/config.json`, to
    choose the name yourself. This costs no extra actions.
  - **Without a project** (for example in your home folder), `start_context` includes every
    project, but `save_memory` saves to `default`.
- **Claude Code, Cursor and Claude Desktop**: adds a `memoria` MCP server so the agent can use
  Memoria's tools (`start_context`, `find_memory`, `save_memory`, ...) itself. Memoria tells it to
  call `start_context` once at the start of a session, and `find_memory` later only when it needs
  something specific.

Every client runs the local `memoria-agent mcp` command, which reads your key from
`~/.memoria/config.json` and forwards requests to `https://www.memoriaagent.site/mcp`.
Your key is never copied into Claude, Cursor or Desktop config files.

## What it costs

`start_context` costs 1 action, and so does a search (`find_memory` or `list_memories`). A save (`save_memory`) costs 1 action
for a note of up to 1,000 characters and 2 actions above that. 1 credit = 2 actions = $0.15 in
USDC or USDG, or $0.09375 worth of $MEMORIA (the amount follows the live token price). New
accounts get 10 starter credits (20 actions).

**By default each Claude Code session costs 2 actions (1 credit):** one `start_context` when it starts,
one save when it ends (the session summary is at most 1,000 characters, so it costs 1 action).
With the extra prompt search turned on (`--prompt-recall`, below), up to 3 actions.

- Resuming, clearing or compacting a session reuses the last digest (cached for 6 hours in
  `~/.memoria/cache`) instead of calling `start_context` again.
- Nothing is saved for empty or trivial sessions, and a session is never saved twice.
- Nothing is charged when no key is set.
- It does not hook Claude Code's `Stop` event, which fires after every reply.
- Checking your balance (`get_balance`) is free; the start digest shows your actions left.

## Get a key

Sign up at [memoriaagent.site](https://www.memoriaagent.site/docs) to get your own key
(`mem_...`). The public demo keys on the docs page are read-only and can't save anything, so
`init` refuses them.

## Set up

```
npx memoria-agent init
```

It asks for your key (or reads `MEMORIA_API_KEY`) and sets up every client it finds:
Claude Code (`~/.claude`), Cursor (`~/.cursor`) and Claude Desktop. Options:

| Option | What it does |
| --- | --- |
| `--dry-run` | Shows what would change, writes nothing |
| `--claude-code`, `--cursor`, `--claude-desktop` | Set up only these clients |
| `--all` | Set up all three, even if their folders don't exist yet |
| `--prompt-recall` | Also search Memoria when you send a request (see below) |

Before changing a file it saves a copy next to it (`settings.json.memoria-bak`). It leaves files
it can't read alone, and running it again doesn't add duplicates.

The hooks run the installed `memoria-agent` command (not `npx`, which is too slow for hooks). If
`memoria-agent` isn't installed globally, `init` puts a copy in `~/.memoria/app` and points the
hooks there. To use a global install instead, run `npm install -g memoria-agent` and then
`memoria-agent init` again.

After setting up Claude Desktop, fully quit and reopen it.

## Prompt recall (optional, costs more)

```
npx memoria-agent init --prompt-recall
```

This also searches Memoria when you send a real request. It runs **at most once per session**
by default (1 extra action) and skips short replies like "ok", "thanks" or "continue". So a
session can cost up to 3 actions instead of 2. Run `init` again without the flag to turn it off.

## Your key

The key is stored only in `~/.memoria/config.json` (`%USERPROFILE%\.memoria\config.json` on
Windows), readable only by you (mode 0600) on macOS and Linux:

```json
{ "url": "https://www.memoriaagent.site", "apiKey": "mem_..." }
```

`MEMORIA_API_KEY` and `MEMORIA_URL` environment variables override the file. `init`, `status`
and the hooks never print the full key.

Before anything is sent to Memoria (and in anything the hooks print), known secret patterns
such as API keys, tokens, JWTs and private keys are replaced with `[REDACTED]`. This is
pattern-based: it catches common formats, **not every possible secret**. Don't paste secrets
into sessions you don't want summarised.

## Sign memories with your own wallet (optional)

Memoria signs every memory itself. To also prove each memory came from your agent, without
trusting whoever runs Memoria, sign them with your own wallet:

```
memoria-agent wallet new      # make a new wallet (or: memoria-agent wallet import, then paste a private key)
memoria-agent wallet link     # link it to your agent in Memoria (signs a one-time message; free, moves no tokens)
memoria-agent wallet          # show the wallet's address and whether memories are signed with it
```

The wallet's private key is kept only in `~/.memoria/wallet.json` (mode 0600 on macOS and Linux)
and is never printed, logged or sent: only its address and signatures are. Back that file up if
you made a new wallet. Linking needs a key on an account where paying is turned on.

Once linked, every `save_memory`, `update_memory` and `delete_memory` your agent sends through
memoria-agent, and the session summary the hook saves, is signed with the wallet (EIP-712), and
Memoria shows that signature with the memory so anyone can check it. To sign an update, the tool
needs the memory as it is now: if your agent hasn't seen it in this session, it is asked to look it
up with `find_memory` or `list_memories` first. Without a linked wallet nothing changes.

## Check a memory's receipt (optional)

`save_memory` and `update_memory` return a `receipt`: the exact signed content and its hash,
Memoria's signature, your wallet's signature (if you signed it) and the memory's leaf in
Memoria's hourly anchors. Save it as a JSON file. After the next hourly batch, the free
`get_receipt` tool returns the same receipt with its Merkle proof, batch, root, anchor contract
and Robinhood Chain transaction. Check either one without Memoria:

```
memoria-agent receipt verify receipt.json              # asks a public Robinhood Chain RPC
memoria-agent receipt verify receipt.json --rpc URL    # your own RPC
memoria-agent receipt verify receipt.json --no-chain   # no network at all
```

It checks the content hash, the signatures, the leaf, the Merkle proof and, on chain, that the
transaction posted that batch's root from the anchor contract. Memoria's own signature shows the
memory wasn't changed, but not who holds Memoria's key: your wallet signature and the chain are
the parts that need no trust in Memoria.

## Other commands

```
memoria-agent status        # key (masked), URL and which clients are set up
memoria-agent uninstall     # remove the hooks and MCP entries this tool added (--dry-run to preview)
```

`uninstall` leaves `~/.memoria/config.json` (your key) in place. Delete the `~/.memoria` folder
yourself if you want it gone.

Set `MEMORIA_DEBUG=1` to see hook errors on stderr. Hooks always exit 0, so they never block
Claude Code.

## Links

- Memoria docs: https://www.memoriaagent.site/docs
- Claude Code hooks: https://code.claude.com/docs/en/hooks

Needs Node.js 20 or newer, and Memoria v0.6.1 or newer if you run your own server. No dependencies.
