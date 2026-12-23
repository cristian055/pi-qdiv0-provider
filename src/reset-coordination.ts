import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { creditsConsumed } from "./insufficient-credits.ts";
import { qdiv0AgentDir } from "./model-filter.ts";

/**
 * Cross-session coordination for banked resets. A reset restores AI credits for the
 * whole account, so every Pi session on this machine must learn about it, and two
 * sessions must never spend two resets for the same shortage. All files live in Pi's
 * agent directory next to `qdiv0.json`.
 */
export const RESET_SIGNAL_FILE = "qdiv0-reset-signal.json";
export const RESET_LOCK_FILE = "qdiv0-reset.lock";

/** A redeem this close before a 402 may have landed while the failed request was in flight. */
export const RESET_RACE_WINDOW_MS = 60_000;
const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 60_000;
const LOCK_POLL_MS = 200;

export interface ResetLockOptions {
	waitMs?: number;
	pollMs?: number;
	/** A lock whose file was not touched for this long is treated as left behind. */
	staleMs?: number;
}

export type LockResult<T> = { acquired: true; value: T } | { acquired: false };

export interface ResetCoordination {
	/** Tells every Pi session on this machine that a redeem was just attempted. */
	signalRedeem(nowMs: number): void;
	/** When the last redeem signal was written, from any session. */
	lastRedeemAt(): number | undefined;
	/** Runs `run` while holding the machine-wide redeem lock. */
	withLock<T>(run: () => Promise<T>): Promise<LockResult<T>>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function errorCode(error: unknown): unknown {
	return (error as { code?: unknown }).code;
}

/** True when the lock vanished or was stale and is now removed, so acquiring can be retried at once. */
function removeIfStale(path: string, staleMs: number): boolean {
	let modifiedMs: number;
	try {
		modifiedMs = statSync(path).mtimeMs;
	} catch (error) {
		return errorCode(error) === "ENOENT";
	}
	if (Date.now() - modifiedMs <= staleMs) return false;
	try {
		unlinkSync(path);
		return true;
	} catch (error) {
		return errorCode(error) === "ENOENT";
	}
}

/**
 * Exclusive lock file shared by every Pi process on this machine. The holder keeps it
 * fresh with a heartbeat; a file left untouched for a minute belongs to a crashed
 * process. When the directory cannot hold a lock file the work runs unlocked.
 */
export async function withResetLock<T>(
	path: string,
	run: () => Promise<T>,
	lockOptions: ResetLockOptions = {},
): Promise<LockResult<T>> {
	const waitMs = lockOptions.waitMs ?? LOCK_WAIT_MS;
	const pollMs = lockOptions.pollMs ?? LOCK_POLL_MS;
	const staleMs = lockOptions.staleMs ?? LOCK_STALE_MS;
	const started = Date.now();
	let held = false;
	for (;;) {
		try {
			mkdirSync(join(path, ".."), { recursive: true });
			const fd = openSync(path, "wx");
			try {
				writeSync(fd, `${process.pid}\n`);
			} finally {
				closeSync(fd);
			}
			held = true;
			break;
		} catch (error) {
			if (errorCode(error) !== "EEXIST") break;
			if (removeIfStale(path, staleMs)) continue;
			// A live lock, or one that cannot be removed: wait within the budget, never spin.
			if (Date.now() - started >= waitMs) return { acquired: false };
			await sleep(pollMs);
		}
	}
	const heartbeat = held
		? setInterval(() => {
				try {
					const now = new Date();
					utimesSync(path, now, now);
				} catch {
					// The next beat retries.
				}
			}, Math.max(5, Math.floor(staleMs / 4)))
		: undefined;
	heartbeat?.unref?.();
	try {
		return { acquired: true, value: await run() };
	} finally {
		if (heartbeat) clearInterval(heartbeat);
		if (held) {
			try {
				unlinkSync(path);
			} catch {
				// Already gone.
			}
		}
	}
}

/** File-backed coordination in Pi's agent directory (or `dir`, for tests). */
export function fileResetCoordination(
	dir: () => string = qdiv0AgentDir,
	lockOptions: ResetLockOptions = {},
): ResetCoordination {
	return {
		signalRedeem(nowMs) {
			try {
				mkdirSync(dir(), { recursive: true });
				writeFileSync(
					join(dir(), RESET_SIGNAL_FILE),
					`${JSON.stringify({ redeemedAt: new Date(nowMs).toISOString() })}\n`,
				);
			} catch {
				// Other sessions still find the reset through their periodic balance check.
			}
		},
		lastRedeemAt() {
			try {
				const data = JSON.parse(readFileSync(join(dir(), RESET_SIGNAL_FILE), "utf-8")) as {
					redeemedAt?: unknown;
				};
				const at = typeof data.redeemedAt === "string" ? Date.parse(data.redeemedAt) : Number.NaN;
				return Number.isFinite(at) ? at : undefined;
			} catch {
				return undefined;
			}
		},
		withLock(run) {
			return withResetLock(join(dir(), RESET_LOCK_FILE), run, lockOptions);
		},
	};
}

export interface CreditsSnapshot {
	allowance?: number;
	available?: number;
	reserved?: number;
}

export interface RestoredCheck {
	/** Credits the failed request needed, when the 402 said so. */
	required?: number;
	/** Last redeem signal from any session on this machine. */
	signalAt?: number;
	/** When this session's request failed. */
	failedAt?: number;
	/** Only hard balance evidence counts (used right before a redeem and after a recent resume). */
	strict?: boolean;
}

/**
 * True when the shortage behind a 402 is over without spending another reset here.
 *
 * Spent credits (allowance minus available minus reserved) only grow while a period
 * runs, even when finished requests refund part of their reservation; they drop only
 * when a reset is redeemed or a new period starts. A drop since the snapshot is
 * therefore proof that credits came back. Outside strict mode, a redeem signal from
 * another session in the minute before the failure also counts, because the snapshot
 * may have been read after that redeem while the failed request was in flight.
 */
export function creditsRestored(
	snapshot: CreditsSnapshot | undefined,
	fresh: CreditsSnapshot,
	check: RestoredCheck = {},
): boolean {
	if (check.required !== undefined && (fresh.available === undefined || fresh.available < check.required)) {
		return false;
	}
	// A plan upgrade mid-period raises the allowance and what is available, while spent
	// credits do not drop. Once read, the larger allowance is the baseline, so it cannot loop.
	if (
		snapshot?.allowance !== undefined &&
		snapshot.available !== undefined &&
		fresh.allowance !== undefined &&
		fresh.available !== undefined &&
		fresh.allowance > snapshot.allowance &&
		fresh.available > snapshot.available
	) {
		return true;
	}
	if (snapshot) {
		const spentBefore = creditsConsumed({ ...snapshot, resets: [] });
		const spentNow = creditsConsumed({ ...fresh, resets: [] });
		if (spentBefore !== undefined && spentNow !== undefined) {
			if (spentNow < spentBefore) return true;
		} else if (
			snapshot.available !== undefined &&
			fresh.available !== undefined &&
			fresh.available > snapshot.available
		) {
			return true;
		}
	}
	if (check.strict) return false;
	// Only a signal from around the failure, and only with credits actually available
	// (a signal may come from another account or from a redeem that did not apply);
	// a later signal must show up in the balance.
	if (
		fresh.available !== undefined &&
		fresh.available > 0 &&
		check.signalAt !== undefined &&
		check.failedAt !== undefined &&
		check.signalAt >= check.failedAt - RESET_RACE_WINDOW_MS &&
		check.signalAt <= check.failedAt
	) {
		return true;
	}
	return (
		check.required !== undefined &&
		snapshot?.available !== undefined &&
		snapshot.available >= check.required
	);
}
