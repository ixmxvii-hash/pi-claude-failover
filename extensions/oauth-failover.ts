/**
 * oauth-failover
 * --------------
 * Rotate between multiple accounts on any OAuth/subscription provider in pi.
 *
 * Works with providers that log in via subscription OAuth — Anthropic
 * (Claude Pro/Max, incl. pi-black), OpenAI (ChatGPT / Codex), xAI, Kimi,
 * Radius, OpenRouter and friends. For each enabled provider it registers
 * clone slots "<provider>-2", "<provider>-3", ... that share the base
 * provider's streaming implementation (pi-black's Claude Code conventions
 * included, when pi-black is installed) but have their own credential slot
 * in auth.json.
 *
 * Log in each account once (e.g. /login anthropic, /login anthropic-2),
 * optionally name the slots, and when a turn fails with a usage/quota error
 * (after pi's own retries), the extension rotates to the next account on the
 * same model and re-sends your last prompt. Rotations are capped per prompt
 * (at most one full cycle), so it stops and warns when every account is
 * exhausted.
 *
 * Config: ~/.pi/agent/oauth-failover.json (optional)
 * {
 *   "providers": {
 *     "anthropic":    { "slots": 2, "names": { "1": "Main", "2": "Work" } },
 *     "openai-codex": { "slots": 2, "names": { "1": "Personal", "2": "Work" } }
 *   }
 * }
 * - "slots": how many accounts to register (default 2; auto-extends for
 *   credentials that already exist, e.g. an anthropic-3 login).
 * - "names": friendly label per slot, shown in the login menu, /model
 *   picker, /failover status and notifications.
 * Providers with a stored OAuth credential are enabled automatically; add a
 * config entry to pre-register slots for a provider before logging in.
 *
 * Commands:
 *   /failover              status: accounts per provider, which is active
 *   /failover-switch [p]   switch a provider to its next configured account
 *   /failover-name p n L   name an account slot (e.g. /failover-name anthropic 2 Work)
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const CONFIG_FILE = join(AGENT_DIR, "oauth-failover.json");
const ENTRY_TYPE = "oauth-failover";

// HTTP statuses that hint at quota/auth exhaustion. pi already retries
// transient rate limits, so a turn that still ends in error is likely real.
const QUOTA_STATUSES = new Set([401, 403, 429]);
// Fired only for turns that ended in error after pi's retries.
const QUOTA_PATTERN = /usage|quota|exhaust|billing|rate.?limit|too many requests|limit/i;
const SLOT_RE = /^(.+)-(\d+)$/;

interface ProviderFailoverConfig {
	slots?: number;
	names?: Record<string, string>;
}
interface FailoverConfig {
	providers?: Record<string, ProviderFailoverConfig>;
}

function loadConfig(): FailoverConfig {
	try {
		return JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as FailoverConfig;
	} catch {
		return {};
	}
}

function saveConfig(config: FailoverConfig): void {
	writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
}

function readAuthKeys(): string[] {
	try {
		return Object.keys(JSON.parse(readFileSync(join(AGENT_DIR, "auth.json"), "utf8")));
	} catch {
		return [];
	}
}

function slotId(provider: string, n: number): string {
	return n === 1 ? provider : `${provider}-${n}`;
}

function slotNumber(id: string): number {
	const match = id.match(SLOT_RE);
	if (!match) return 1;
	const n = Number(match[2]);
	return Number.isInteger(n) && n >= 2 ? n : 1;
}

function slotLabel(config: FailoverConfig, provider: string, n: number): string {
	const names = config.providers?.[provider]?.names;
	if (n === 1) return names?.["1"] ?? "Main";
	return names?.[String(n)] ?? `Account ${n}`;
}

export default function (pi: ExtensionAPI) {
	// slot provider id -> base provider id (includes the base itself)
	const managed = new Map<string, string>();
	// base provider id -> number of slots
	const managedSlots = new Map<string, number>();
	// base provider id -> currently active slot number
	const active = new Map<string, number>();
	// base provider id -> switches used during the current prompt
	const rotations = new Map<string, number>();
	let lastPrompt = "";
	let quotaHint = false;
	let retryQueued = false;

	function registerSlotClones(ctx: ExtensionContext, config: FailoverConfig, baseId: string): void {
		const base = ctx.modelRegistry.getProvider(baseId);
		if (!base || !base.auth?.oauth) return; // only subscription/OAuth providers
		const cfg = config.providers?.[baseId];
		const existingSlots = readAuthKeys().filter((key) => key.startsWith(`${baseId}-`)).length;
		const slotCount = Math.max(2, cfg?.slots ?? 2, existingSlots + 1);
		managed.set(baseId, baseId);
		for (let n = 2; n <= slotCount; n++) {
			const id = slotId(baseId, n);
			const label = slotLabel(config, baseId, n);
			const clone: Provider = {
				...base,
				id,
				name: `${base.name} (${label})`,
				getModels: () => base.getModels().map((model) => ({ ...model, provider: id })),
			};
			pi.registerProvider(clone);
			managed.set(id, baseId);
		}
		managedSlots.set(baseId, slotCount);
	}

	function detectBases(ctx: ExtensionContext, config: FailoverConfig): string[] {
		const bases = new Set<string>(Object.keys(config.providers ?? {}));
		const known = new Set(ctx.modelRegistry.getAvailable().map((model) => model.provider));
		for (const key of readAuthKeys()) {
			if (!known.has(key)) continue;
			if (key.match(SLOT_RE)) continue; // a slot, not a base
			bases.add(key);
		}
		return [...bases];
	}

	function restoreState(ctx: ExtensionContext): void {
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === ENTRY_TYPE) {
				const data = entry.data as { provider?: string; slot?: number } | undefined;
				if (data?.provider && typeof data.slot === "number" && managed.has(data.provider)) {
					active.set(data.provider, data.slot);
				}
			}
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		const config = loadConfig();
		for (const base of detectBases(ctx, config)) registerSlotClones(ctx, config, base);
		restoreState(ctx);
	});

	pi.on("before_agent_start", (event) => {
		lastPrompt = event.prompt;
		quotaHint = false;
		retryQueued = false;
	});

	pi.on("after_provider_response", (event, ctx) => {
		if (ctx.model && managed.has(ctx.model.provider) && QUOTA_STATUSES.has(event.status)) {
			quotaHint = true;
		}
	});

	pi.on("message_end", async (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant") return;

		if (message.stopReason !== "error") {
			rotations.clear(); // a turn succeeded, reset the rotation budget
			quotaHint = false;
			return;
		}

		const current = ctx.model;
		if (!current) return;
		const baseId = managed.get(current.provider);
		if (!baseId) return;

		const errorMessage = message.errorMessage ?? "";
		if (!quotaHint && !QUOTA_PATTERN.test(errorMessage)) return;
		quotaHint = false;
		if (retryQueued) return;

		const slotCount = managedSlots.get(baseId) ?? 1;
		const currentSlot = slotNumber(current.provider);
		const used = rotations.get(baseId) ?? 0;
		if (used >= slotCount) {
			ctx.ui.notify(
				`oauth-failover: all ${slotCount} account(s) for "${baseId}" exhausted on this prompt. Run /failover for status.`,
				"warning",
			);
			return;
		}

		const config = loadConfig();
		for (let step = 1; step < slotCount; step++) {
			const n = ((currentSlot - 1 + step) % slotCount) + 1;
			if (n === currentSlot) continue;
			const id = slotId(baseId, n);
			if (!ctx.modelRegistry.getProvider(id)) continue;
			if (!ctx.modelRegistry.getProviderAuthStatus(id)?.configured) continue;
			const model = ctx.modelRegistry.find(id, current.id);
			if (!model) continue;
			let ok = false;
			try {
				ok = await pi.setModel(model);
			} catch {
				ok = false;
			}
			if (!ok) continue;
			active.set(baseId, n);
			rotations.set(baseId, used + 1);
			retryQueued = true;
			pi.appendEntry(ENTRY_TYPE, { provider: baseId, slot: n, at: Date.now(), from: `quota on ${current.provider}` });
			ctx.ui.notify(
				`oauth-failover: ${baseId} -> ${slotLabel(config, baseId, n)} (${id}).`,
				"warning",
			);
			if (lastPrompt) pi.sendUserMessage(lastPrompt, { deliverAs: "followUp" });
			return;
		}

		ctx.ui.notify(
			`oauth-failover: no configured alternate account for "${baseId}". Run /login ${slotId(baseId, 2)} then /failover-switch ${baseId}.`,
			"warning",
		);
	});

	pi.registerCommand("failover", {
		description: "oauth-failover status: accounts per provider and which is active",
		handler: async (_args, ctx) => {
			const config = loadConfig();
			const lines: string[] = [];
			for (const [baseId, slotCount] of managedSlots) {
				const activeSlot = active.get(baseId) ?? 1;
				const parts: string[] = [];
				for (let n = 1; n <= slotCount; n++) {
					const id = slotId(baseId, n);
					const configured = ctx.modelRegistry.getProviderAuthStatus(id)?.configured ? "ok" : "no auth";
					const marker = n === activeSlot ? "*" : " ";
					parts.push(`${marker}#${n} ${slotLabel(config, baseId, n)}:${configured}`);
				}
				lines.push(`${baseId}: ${parts.join(" | ")}`);
			}
			const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none";
			ctx.ui.notify(
				`model: ${current}  ::  ${lines.join("  ::  ") || "no failover providers enabled"}`,
				"info",
			);
		},
	});

	pi.registerCommand("failover-switch", {
		description: "Switch a provider to its next configured account. Usage: /failover-switch [provider]",
		handler: async (args, ctx) => {
			const config = loadConfig();
			const arg = (args ?? "").trim();
			let baseId = managed.has(arg) ? arg : managed.get(arg);
			const current = ctx.model;
			if (!baseId && current) baseId = managed.get(current.provider);
			if (!baseId || !managedSlots.has(baseId)) {
				ctx.ui.notify("Unknown provider. Run /failover to list enabled providers.", "warning");
				return;
			}
			const slotCount = managedSlots.get(baseId) ?? 1;
			const onBase = current && managed.get(current.provider) === baseId;
			const currentSlot = onBase ? slotNumber(current.provider) : active.get(baseId) ?? 1;
			for (let step = 1; step < slotCount; step++) {
				const n = ((currentSlot - 1 + step) % slotCount) + 1;
				if (n === currentSlot) continue;
				const id = slotId(baseId, n);
				if (!ctx.modelRegistry.getProviderAuthStatus(id)?.configured) continue;
				const modelId = onBase ? current!.id : ctx.modelRegistry.getAvailable().find((m) => m.provider === id)?.id;
				if (!modelId) continue;
				const model = ctx.modelRegistry.find(id, modelId);
				if (!model) continue;
				if (!(await pi.setModel(model))) continue;
				active.set(baseId, n);
				pi.appendEntry(ENTRY_TYPE, { provider: baseId, slot: n, at: Date.now(), from: "manual" });
				ctx.ui.notify(
					`oauth-failover: ${baseId} switched to ${slotLabel(config, baseId, n)} (${id}).`,
					"info",
				);
				return;
			}
			ctx.ui.notify(
				`oauth-failover: no configured alternate account for "${baseId}". Run /login ${slotId(baseId, 2)}.`,
				"warning",
			);
		},
	});

	pi.registerCommand("failover-name", {
		description: "Name an account slot. Usage: /failover-name <provider> <slot> <label>",
		handler: async (args, ctx) => {
			const parts = (args ?? "").trim().split(/\s+/);
			if (parts.length < 3) {
				ctx.ui.notify("Usage: /failover-name <provider> <slot> <label>", "warning");
				return;
			}
			const [provider, slotStr, ...labelParts] = parts;
			const slot = Number(slotStr);
			if (!Number.isInteger(slot) || slot < 1) {
				ctx.ui.notify("Slot must be a number >= 1", "warning");
				return;
			}
			const label = labelParts.join(" ");
			const config = loadConfig();
			config.providers ??= {};
			config.providers[provider] ??= {};
			config.providers[provider].names ??= {};
			config.providers[provider].names![String(slot)] = label;
			saveConfig(config);
			if (managedSlots.has(provider)) {
				const base = ctx.modelRegistry.getProvider(provider);
				if (base && base.auth?.oauth) {
					const slotCount = managedSlots.get(provider)!;
					for (let n = 2; n <= slotCount; n++) {
						const id = slotId(provider, n);
						const clone: Provider = {
							...base,
							id,
							name: `${base.name} (${slotLabel(config, provider, n)})`,
							getModels: () => base.getModels().map((model) => ({ ...model, provider: id })),
						};
						pi.registerProvider(clone);
					}
				}
			} else {
				registerSlotClones(ctx, config, provider);
			}
			ctx.ui.notify(`oauth-failover: ${provider} account ${slot} named "${label}".`, "info");
		},
	});
}
