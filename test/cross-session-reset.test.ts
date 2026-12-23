import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";
import {
	creditsRestored,
	fileResetCoordination,
	RESET_LOCK_FILE,
	RESET_RACE_WINDOW_MS,
	type ResetCoordination,
} from "../src/reset-coordination.ts";
import {
	activeResetWaiters,
	ALREADY_RESTORED_TEXT,
	createResetOfferState,
	CREDITS_RESTORED_TEXT,
	errorMessageWithResetHint,
	LOCK_BUSY_TEXT,
	NOT_NOW_OPTION,
	registerResetOffer,
	RESET_RESUME_MESSAGE,
	RESTORED_RESUME_MESSAGE,
	USE_RESET_OPTION,
	WAITING_STATUS_KEY,
	WAITING_STATUS_TEXT,
	WAITING_TEXT,
	type ResetOfferContext,
	type ResetOfferHost,
	type ResetOfferOptions,
} from "../src/reset-offer.ts";
import { qdiv0UseResetResult } from "../src/resets.ts";

// The reset offer reads the autoReset setting from the agent directory's qdiv0.json.
// Isolate it in an empty temp directory so the suite never reads the real Pi agent directory.
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const emptyAgentDir = mkdtempSync(join(tmpdir(), "qdiv0-cross-session-agent-"));
process.env.PI_CODING_AGENT_DIR = emptyAgentDir;

after(() => {
	rmSync(emptyAgentDir, { recursive: true, force: true });
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

const fakeUserKey = "uk_dummy_do_not_leak_731";
const subscriptionsUrl = `${QDIV0_BASE_URL}/billing/subscriptions`;
const redeemUrl = `${QDIV0_BASE_URL}/billing/subscriptions/credits/banked-resets/redeem`;
const ERROR_402 = '402: {"message":"insufficient AI Credits"}';
const EXPIRES = "2099-12-21T00:00:00Z";

/**
 * One fake QDivZero account shared by every simulated Pi session. A redeem restores
 * the whole allowance, exactly like the real endpoint; nothing here reaches the network.
 */
function account(opts: { available?: number; resets?: number; postStatus?: number; postDelayMs?: number } = {}) {
	const state = {
		allowance: 500,
		available: opts.available ?? 380,
		reserved: 0,
		resets: opts.resets ?? 6,
		posts: 0,
		gets: 0,
	};
	const fetchImpl = (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		if (url === subscriptionsUrl && method === "GET") {
			state.gets += 1;
			return json({
				current: {
					model_credit: {
						allowance: state.allowance,
						unit: "ai_credits",
						available: state.available,
						reserved: state.reserved,
						period_end: "2099-12-31T00:00:00Z",
						banked_resets: state.resets > 0 ? [{ remaining: state.resets, expires_at: EXPIRES }] : [],
					},
				},
			});
		}
		if (url === redeemUrl && method === "POST") {
			state.posts += 1;
			if (opts.postDelayMs) await sleep(opts.postDelayMs);
			const status = opts.postStatus ?? 204;
			if (status < 300) {
				state.resets -= 1;
				state.available = state.allowance;
			}
			return new Response(null, { status });
		}
		if (url === `${QDIV0_BASE_URL}/billing/balance`) return json({ balance: 2 });
		return new Response(null, { status: 404 });
	}) as typeof fetch;
	return { state, fetchImpl };
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The wait loop's timer is unref'd so it never keeps a print-mode Pi alive. A test that
 * awaits something only that timer can finish must keep the event loop alive itself,
 * as Pi's interactive UI does.
 */
async function alive<T>(promise: Promise<T>): Promise<T> {
	const keepAlive = setInterval(() => {}, 1_000);
	try {
		return await promise;
	} finally {
		clearInterval(keepAlive);
	}
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
	const started = Date.now();
	while (!condition()) {
		if (Date.now() - started > timeoutMs) assert.fail(`timed out waiting for: ${label}`);
		await sleep(5);
	}
}

/**
 * A modal choice. `undefined` dismisses at once; "open" stays open until the plugin
 * closes it through the abort signal, like a modal nobody is looking at.
 */
type Choice = string | undefined | "open";

function session(opts: { choice?: Choice; hasUI?: boolean } = {}) {
	const selects: Array<{ title: string; options: string[]; aborted: boolean }> = [];
	const notifies: Array<{ text: string; level?: string }> = [];
	const statuses: Array<string | undefined> = [];
	const sent: Array<{ message: any; options?: any }> = [];
	let choice: Choice = "choice" in opts ? opts.choice : "open";
	const ctx: ResetOfferContext = {
		hasUI: opts.hasUI ?? true,
		model: { provider: "qdiv0", id: "subscription:openai/gpt-6.3-astra" },
		ui: {
			select: (title: string, options: string[], selectOpts?: { signal?: AbortSignal }) => {
				const entry = { title, options, aborted: false };
				selects.push(entry);
				if (choice !== "open") return Promise.resolve(choice);
				return new Promise<string | undefined>((resolve) => {
					selectOpts?.signal?.addEventListener("abort", () => {
						entry.aborted = true;
						resolve(undefined);
					});
				});
			},
			confirm: async () => true,
			notify: (text: string, level?: "info" | "warning" | "error") => {
				notifies.push({ text, level });
			},
			setStatus: (key: string, text: string | undefined) => {
				if (key === WAITING_STATUS_KEY) statuses.push(text);
			},
		},
		modelRegistry: {
			getApiKeyForProvider: async () => undefined as string | undefined,
			getProviderAuth: async () => ({ auth: { apiKey: fakeUserKey }, env: { [QDIV0_USER_API_KEY_ENV]: fakeUserKey } }),
		},
	};
	const handlers = new Map<string, Array<(event: any, ctx: ResetOfferContext) => unknown>>();
	const host: ResetOfferHost = {
		on(event, handler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		sendMessage(message, options) {
			sent.push({ message, options });
		},
	};
	const emit = async (event: string, payload: unknown) => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	return {
		ctx,
		host,
		selects,
		notifies,
		statuses,
		sent,
		setChoice(next: Choice) {
			choice = next;
		},
		/** The request fails with a 402 and Pi settles; resolves when the settle handler returns. */
		async fail(aborted = false) {
			await emit("after_provider_response", { status: 402 });
			await emit("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: ERROR_402 }] });
			await emit("agent_settled", { aborted });
		},
		nextTurn: () => emit("turn_start", { turnIndex: 1 }),
		shutdown: () => emit("session_shutdown", {}),
		resumes: () => sent.filter((entry) => entry.options?.triggerTurn === true).length,
	};
}

type Session = ReturnType<typeof session>;

let dir: string;
const sessions: Session[] = [];
const savedUserKey = process.env[QDIV0_USER_API_KEY_ENV];

function start(
	fetchImpl: typeof fetch,
	opts: { choice?: Choice; hasUI?: boolean; coordination?: ResetCoordination | null } & Partial<ResetOfferOptions> = {},
): Session {
	const s = session(opts);
	const coordination = opts.coordination === null ? undefined : (opts.coordination ?? fileResetCoordination(() => dir));
	registerResetOffer(s.host, {
		fetchImpl,
		lookupTimeoutMs: 100,
		state: createResetOfferState(),
		coordination,
		readStoredCredential: opts.readStoredCredential ?? (async () => undefined),
		waitSignalPollMs: 5,
		waitSignalRetryMs: 20,
		waitBalancePollMs: opts.waitBalancePollMs ?? 60_000,
		waitMaxBalancePollMs: opts.waitMaxBalancePollMs ?? 60_000,
	});
	sessions.push(s);
	return s;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "qdiv0-cross-session-"));
	process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
});

afterEach(async () => {
	for (const s of sessions.splice(0)) await s.shutdown();
	assert.equal(activeResetWaiters(), 0, "no wait timer survives a test");
	rmSync(dir, { recursive: true, force: true });
	if (savedUserKey === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
	else process.env[QDIV0_USER_API_KEY_ENV] = savedUserKey;
});

describe("credits restored check", () => {
	const spent = { allowance: 500, available: 380, reserved: 0 };

	it("treats a larger allowance with more available credits as restored (a plan upgrade)", () => {
		// Real figures: consumed rose across the upgrade, so it cannot be the proof.
		const before = { allowance: 7500, available: 1314.217, reserved: 106.847 };
		const after = { allowance: 9116.55, available: 2853.051, reserved: 106.847 };
		assert.equal(creditsRestored(before, after), true);
		assert.equal(creditsRestored(before, after, { strict: true }), true);
		assert.equal(creditsRestored(before, after, { strict: true, required: 2000 }), true);
		assert.equal(creditsRestored(before, after, { required: 3000 }), false);
		// Neither figure alone proves it, and the same reading cannot resume twice.
		assert.equal(creditsRestored(before, { ...after, available: before.available }, { strict: true }), false);
		assert.equal(creditsRestored(before, { allowance: 7500, available: 1400, reserved: 0 }, { strict: true }), false);
		assert.equal(creditsRestored(after, after, { strict: true }), false);
	});

	it("counts a drop in spent credits (a reset or a new period) as restored", () => {
		assert.equal(creditsRestored(spent, { allowance: 500, available: 500, reserved: 0 }), true);
	});

	it("does not count a refunded reservation, which raises available but not spent credits", () => {
		const reserved = { allowance: 500, available: 300, reserved: 80 };
		assert.equal(creditsRestored(reserved, { allowance: 500, available: 350, reserved: 0 }), false);
	});

	it("never counts credits still below what the failed request needed", () => {
		assert.equal(creditsRestored(spent, { allowance: 500, available: 500, reserved: 0 }, { required: 600 }), false);
	});

	it("counts a redeem signal from the minute before the failure, but not a later one and not in strict mode", () => {
		const failedAt = 1_000_000;
		const same = { allowance: 500, available: 480, reserved: 0 };
		assert.equal(creditsRestored(same, same, { failedAt, signalAt: failedAt - RESET_RACE_WINDOW_MS }), true);
		assert.equal(creditsRestored(same, same, { failedAt, signalAt: failedAt - RESET_RACE_WINDOW_MS - 1 }), false);
		assert.equal(creditsRestored(same, same, { failedAt, signalAt: failedAt + 1 }), false);
		assert.equal(creditsRestored(same, same, { failedAt, signalAt: failedAt, strict: true }), false);
	});

	it("never counts a redeem signal when no credits are available (another account, or a redeem that did not apply)", () => {
		const failedAt = 1_000_000;
		const empty = { allowance: 500, available: 0, reserved: 0 };
		assert.equal(creditsRestored(empty, empty, { failedAt, signalAt: failedAt - 1_000 }), false);
	});
});

describe("cross-session reset awareness", () => {
	it("re-reads the balance before the modal and resumes without it when credits are already back", async () => {
		const server = account();
		const s = start(server.fetchImpl);
		// The failed request's error path reads (and caches) the balance first, as the provider does.
		const state = createResetOfferState();
		const options: ResetOfferOptions = {
			fetchImpl: server.fetchImpl,
			readStoredCredential: async () => undefined,
			state,
		};
		await errorMessageWithResetHint(ERROR_402, options);
		const b = session({ choice: "open" });
		registerResetOffer(b.host, { ...options, coordination: fileResetCoordination(() => dir), waitSignalPollMs: 5 });
		sessions.push(b);
		server.state.available = 500; // another session redeemed meanwhile
		await b.fail();
		assert.equal(b.selects.length, 0, "no modal");
		assert.equal(b.resumes(), 1);
		assert.equal(b.sent[0]?.message.content, RESTORED_RESUME_MESSAGE);
		assert.equal(b.notifies.at(-1)?.text, CREDITS_RESTORED_TEXT);
		assert.equal(server.state.posts, 0);
		assert.equal(s.resumes(), 0);
	});

	it("closes a stale open modal when another session redeems, and resumes without spending", async () => {
		const server = account();
		const background = start(server.fetchImpl, { choice: "open" });
		const pendingSettle = background.fail();
		await waitFor(() => background.selects.length === 1, "background modal open");
		assert.deepEqual(background.statuses, [WAITING_STATUS_TEXT]);

		const watched = start(server.fetchImpl, { choice: USE_RESET_OPTION });
		await watched.fail();
		assert.equal(server.state.posts, 1);
		assert.equal(watched.sent[0]?.message.content, RESET_RESUME_MESSAGE);

		await alive(pendingSettle);
		assert.equal(background.selects[0]?.aborted, true, "the modal was closed through its abort signal");
		assert.equal(background.resumes(), 1);
		assert.equal(background.sent[0]?.message.content, RESTORED_RESUME_MESSAGE);
		assert.equal(background.statuses.at(-1), undefined, "the waiting status is cleared");
		assert.equal(server.state.posts, 1, "still one redeem");
	});

	it("never spends a second reset when the user clicks Use 1 reset after credits rose elsewhere", async () => {
		const server = account();
		let releaseClick: (value: string) => void = () => {};
		const b = session({ choice: "open" });
		b.ctx.ui.select = (title: string, options: string[]) => {
			b.selects.push({ title, options, aborted: false });
			return new Promise<string | undefined>((resolve) => {
				releaseClick = resolve;
			});
		};
		registerResetOffer(b.host, {
			fetchImpl: server.fetchImpl,
			readStoredCredential: async () => undefined,
			state: createResetOfferState(),
			coordination: fileResetCoordination(() => dir),
			waitSignalPollMs: 5,
			waitBalancePollMs: 60_000,
		});
		sessions.push(b);
		const settle = b.fail();
		await waitFor(() => b.selects.length === 1, "modal open");
		server.state.available = 500; // restored in the console; nothing tells this session
		releaseClick(USE_RESET_OPTION);
		await settle;
		assert.equal(server.state.posts, 0, "the fresh read right before the redeem saw the credits");
		assert.equal(b.notifies.at(-1)?.text, ALREADY_RESTORED_TEXT);
		assert.equal(b.resumes(), 1);
		assert.equal(b.sent[0]?.message.content, RESTORED_RESUME_MESSAGE);
	});

	it("a session answered Not now keeps waiting and resumes on the redeem signal", async () => {
		const server = account();
		const declined = start(server.fetchImpl, { choice: NOT_NOW_OPTION });
		await declined.fail();
		assert.equal(declined.notifies.at(-1)?.text, WAITING_TEXT);
		assert.equal(declined.resumes(), 0);

		const watched = start(server.fetchImpl, { choice: USE_RESET_OPTION });
		await watched.fail();
		await waitFor(() => declined.resumes() === 1, "declined session resumed");
		assert.equal(declined.sent[0]?.message.content, RESTORED_RESUME_MESSAGE);
		assert.equal(server.state.posts, 1);
	});

	it("a session whose run ended with the 402 and no UI resumes on the redeem signal", async () => {
		const server = account();
		const headless = start(server.fetchImpl, { hasUI: false });
		await headless.fail();
		assert.equal(headless.selects.length, 0);
		assert.equal(headless.resumes(), 0);

		const watched = start(server.fetchImpl, { choice: USE_RESET_OPTION });
		await watched.fail();
		await waitFor(() => headless.resumes() === 1, "headless session resumed");
		assert.equal(server.state.posts, 1);
	});

	it("does not resume after an explicit abort, nor after the user typed a new message", async () => {
		const server = account();
		const aborted = start(server.fetchImpl, { choice: NOT_NOW_OPTION });
		await aborted.fail(true);
		const tookOver = start(server.fetchImpl, { choice: NOT_NOW_OPTION });
		await tookOver.fail();
		await tookOver.nextTurn();
		assert.equal(tookOver.statuses.at(-1), undefined, "the waiting status is cleared");

		const watched = start(server.fetchImpl, { choice: USE_RESET_OPTION });
		await watched.fail();
		await sleep(100);
		assert.equal(aborted.selects.length, 0);
		assert.equal(aborted.resumes(), 0);
		assert.equal(tookOver.resumes(), 0);
		assert.equal(watched.resumes(), 1);
	});

	it("five sessions in every waiting state: one redeem, five resumes", async () => {
		const server = account();
		const openModal = start(server.fetchImpl, { choice: "open" });
		const openSettle = openModal.fail();
		const declined = start(server.fetchImpl, { choice: NOT_NOW_OPTION });
		await declined.fail();
		const dismissed = start(server.fetchImpl, { choice: undefined });
		await dismissed.fail();
		const headless = start(server.fetchImpl, { hasUI: false });
		await headless.fail();
		await waitFor(() => openModal.selects.length === 1, "modal open");

		const watched = start(server.fetchImpl, { choice: USE_RESET_OPTION });
		await watched.fail();
		await alive(openSettle);
		const all = [openModal, declined, dismissed, headless, watched];
		await waitFor(() => all.every((s) => s.resumes() === 1), "every session resumed once");
		assert.equal(server.state.posts, 1);
		assert.equal(server.state.resets, 5);
		await sleep(50);
		assert.deepEqual(
			all.map((s) => s.resumes()),
			[1, 1, 1, 1, 1],
			"no session resumes twice",
		);
	});

	it("two sessions clicking Use 1 reset at the same moment spend one reset", async () => {
		const server = account({ postDelayMs: 40 });
		const first = start(server.fetchImpl, { choice: USE_RESET_OPTION });
		const second = start(server.fetchImpl, { choice: USE_RESET_OPTION });
		await Promise.all([first.fail(), second.fail()]);
		assert.equal(server.state.posts, 1, "the lock plus the fresh re-read stop the second redeem");
		assert.equal(first.resumes() + second.resumes(), 2);
		const texts = [...first.notifies, ...second.notifies].map((n) => n.text);
		assert.ok(texts.includes(ALREADY_RESTORED_TEXT));
	});

	it("spends nothing and keeps waiting when another process holds the redeem lock", async () => {
		const server = account();
		writeFileSync(join(dir, RESET_LOCK_FILE), "424242\n");
		const s = start(server.fetchImpl, {
			choice: USE_RESET_OPTION,
			coordination: fileResetCoordination(() => dir, { waitMs: 50, pollMs: 5 }),
		});
		await s.fail();
		assert.equal(server.state.posts, 0);
		assert.equal(s.notifies.at(-1)?.text, LOCK_BUSY_TEXT);
		assert.equal(s.statuses.at(-1), WAITING_STATUS_TEXT, "still waiting");
	});

	it("finds credits restored elsewhere through the balance check when no signal arrives", async () => {
		const server = account();
		const s = start(server.fetchImpl, { choice: NOT_NOW_OPTION, waitBalancePollMs: 20, waitMaxBalancePollMs: 40 });
		await s.fail();
		assert.equal(s.resumes(), 0);
		server.state.available = 500; // console redeem or new period: no local signal
		await waitFor(() => s.resumes() === 1, "resumed after a balance check");
		assert.equal(server.state.posts, 0);
	});

	it("after a resume on restored credits, a new 402 needs balance proof, so it cannot loop", async () => {
		const server = account({ available: 480 });
		const coordination = fileResetCoordination(() => dir);
		coordination.signalRedeem(Date.now());
		const s = start(server.fetchImpl, { choice: NOT_NOW_OPTION, coordination });
		// A redeem signal right before the failure: the request was in flight during it.
		await s.fail();
		assert.equal(s.resumes(), 1);
		assert.equal(s.selects.length, 0);
		await s.nextTurn();
		await s.fail();
		assert.equal(s.resumes(), 1, "no second resume from the same signal");
		assert.equal(s.selects.length, 1, "the modal is offered instead");
	});

	it("a second 402 right after a confirmed reset here resumes once on its own signal and never re-asks", async () => {
		const server = account();
		const s = start(server.fetchImpl, { choice: USE_RESET_OPTION });
		await s.fail();
		assert.equal(server.state.posts, 1);
		assert.equal(s.resumes(), 1);
		await s.nextTurn();
		// The resumed task spends a little, then the gateway (not caught up yet) refuses again.
		server.state.available = 470;
		await s.fail();
		assert.equal(s.resumes(), 2, "resumed again instead of staying paused");
		assert.equal(s.sent[1]?.message.content, RESTORED_RESUME_MESSAGE);
		await s.nextTurn();
		await s.fail();
		assert.equal(s.resumes(), 2, "the loop guard stops a third automatic resume");
		assert.equal(s.selects.length, 1, "no new modal during the two-minute suppression");
		assert.equal(s.statuses.at(-1), WAITING_STATUS_TEXT, "the session waits instead of stopping silently");
		assert.equal(server.state.posts, 1);
	});

	it("keeps watching after a balance check that hangs on the credential read", async () => {
		const server = account();
		delete process.env[QDIV0_USER_API_KEY_ENV];
		let reads = 0;
		const s = start(server.fetchImpl, {
			choice: NOT_NOW_OPTION,
			readStoredCredential: async () => {
				reads += 1;
				// The first check after the signal never gets its credential back.
				if (reads === 3) return new Promise<never>(() => {});
				return { type: "api_key" as const, key: "tk_dummy_account_732", env: { [QDIV0_USER_API_KEY_ENV]: fakeUserKey } };
			},
		});
		await s.fail();
		assert.equal(s.statuses.at(-1), WAITING_STATUS_TEXT);
		fileResetCoordination(() => dir).signalRedeem(Date.now());
		server.state.available = 500;
		await waitFor(() => s.resumes() === 1, "resumed after the hung check timed out");
		assert.ok(reads >= 4, "a later check ran");
	});

	it("retries a redeem signal whose balance check failed instead of dropping it", async () => {
		const server = account();
		const failingOnce = (async (input: unknown, init?: RequestInit) => {
			if (String(input) === subscriptionsUrl && server.state.gets === 2) {
				server.state.gets += 1;
				return new Response(null, { status: 503 });
			}
			return server.fetchImpl(input as string, init);
		}) as typeof fetch;
		const s = start(failingOnce, { choice: NOT_NOW_OPTION });
		await s.fail();
		assert.equal(server.state.gets, 2, "the settle read the balance twice");
		fileResetCoordination(() => dir).signalRedeem(Date.now());
		server.state.available = 500;
		await waitFor(() => s.resumes() === 1, "resumed on the retried signal");
		assert.equal(server.state.posts, 0);
	});

	it("announces confirmed and unknown-outcome redeems on the signal, never failed ones", async () => {
		const confirmations: number[] = [];
		const coordination = { signalRedeem: (at: number) => void confirmations.push(at) };
		const ctx = session().ctx;
		const ok = account();
		const result = await qdiv0UseResetResult("", ctx, {
			fetchImpl: ok.fetchImpl,
			readStoredCredential: async () => undefined,
			source: "offer",
			coordination,
		});
		assert.equal(result.outcome, "confirmed");
		assert.equal(confirmations.length, 1);

		const unknown = account({ postStatus: 502 });
		assert.equal(
			(await qdiv0UseResetResult("", ctx, { fetchImpl: unknown.fetchImpl, source: "offer", coordination })).outcome,
			"ambiguous",
		);
		assert.equal(confirmations.length, 2);

		const refused = account({ postStatus: 409 });
		assert.equal(
			(await qdiv0UseResetResult("", ctx, { fetchImpl: refused.fetchImpl, source: "offer", coordination })).outcome,
			"failed",
		);
		assert.equal(confirmations.length, 2);
	});
});
