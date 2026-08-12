# oauth-failover

Rotate between **multiple accounts on any OAuth/subscription provider** inside [pi](https://pi.dev) — no separate profiles, no manual switching. When one account's usage runs out, pi switches to the next account on the same model and re-sends your prompt automatically.

Works with any provider pi can log into via subscription OAuth:

| Provider | Logins |
|---|---|
| Anthropic (Claude Pro/Max) | `/login anthropic`, `/login anthropic-2`, ... |
| OpenAI (ChatGPT Plus/Pro → Codex) | `/login openai-codex`, `/login openai-codex-2`, ... |
| xAI (Grok/X subscription) | `/login xai`, `/login xai-2`, ... |
| Kimi, Radius, OpenRouter, ... | same pattern |

Compatible with [pi-black](https://github.com/paoloanzn/pi-black): the backup slots clone the *registered* Anthropic provider, so pi-black's Claude Code request conventions apply to every account — subscription-mode without API usage.

## How it works

- For each enabled provider it registers clone slots `provider-2`, `provider-3`, ... that share the base provider's streaming/auth implementation but have **their own credential slot** in `~/.pi/agent/auth.json` (auto-refreshed by pi, like any normal login).
- When a turn fails with a usage/quota error (after pi's own retries), it rotates to the next configured account on the same model (`pi.setModel`) and re-sends your last prompt.
- Rotations are capped at one full cycle per prompt — when every account is exhausted it stops and warns you.

## Requirements

- pi **0.84.x** (match your pi-black pin if you use it)
- Optional: [pi-black](https://github.com/paoloanzn/pi-black) for subscription-mode Claude

## Install

**Option A — native pi package (recommended):**

```bash
pi install git:github.com/ixmxvii-hash/oauth-failover
```

**Option B — install script:**

```bash
curl -fsSL https://raw.githubusercontent.com/ixmxvii-hash/oauth-failover/main/install.sh | sh
```

Then restart pi or run `/reload`.

> If you previously copied the standalone extension into `~/.pi/agent/extensions/` by hand, remove that copy before installing the package — otherwise it loads twice (double retries, suffixed commands).

## Setup

1. Log in each account once (each opens your browser):

```text
/login anthropic        # Claude account #1
/login anthropic-2      # Claude account #2  (Claude Pro/Max)
/login openai-codex     # ChatGPT account #1
/login openai-codex-2   # ChatGPT account #2
```

2. (Optional) name your slots so you can tell them apart:

```text
/failover-name anthropic 2 Work
/failover-name openai-codex 2 Personal
```

3. Select a model and go. Providers with a stored OAuth credential are enabled automatically.

## Commands

| Command | What it does |
|---|---|
| `/failover` | Status: accounts per provider (`*` = active), auth state, current model |
| `/failover-switch [provider]` | Manually rotate a provider to its next configured account (default: current model's provider) |
| `/failover-name <provider> <slot> <label>` | Name an account slot (shows in login menu, model picker, status) |

## Configuration

Optional file `~/.pi/agent/oauth-failover.json`:

```json
{
  "providers": {
    "anthropic":    { "slots": 2, "names": { "1": "Main", "2": "Work" } },
    "openai-codex": { "slots": 3, "names": { "1": "Personal", "2": "Work", "3": "Team" } }
  }
}
```

- `slots` — how many accounts to register (default `2`; auto-extends when more credentials already exist, e.g. an `anthropic-3` login).
- `names` — friendly labels per slot (`1` = the base login). Overrides are picked up at the next session start; `/failover-name` applies them immediately.

## Troubleshooting

- **`provider-2` not in `/login` menu** — the extension isn't loaded: check it installed and run `/reload`.
- **`/failover-switch` says "no configured alternate account"** — run `/login <provider>-2` first.
- **Failover never fires** — the error text may not match the pattern; switch manually with `/failover-switch`, or loosen `QUOTA_PATTERN` at the top of the extension.
- **All accounts exhausted** — pi stops and tells you; there is no further slot.

## Notes

- Unofficial project, not affiliated with Anthropic, OpenAI, xAI, or the pi project. Use only with accounts you own, and make sure the behavior complies with the service terms you agreed to.
- With Claude Pro/Max used through third-party harnesses, usage draws from Anthropic's *extra usage* (billed per token) — "running out" may be that cap rather than your plan window. The failover catches either.

## License

MIT
