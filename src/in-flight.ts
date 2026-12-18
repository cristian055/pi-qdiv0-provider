/**
 * Process-wide count of qdiv0 requests currently in flight. Cache warming reads it so a
 * warm replay never takes a request slot that a real request needs (Lite allows 2).
 */
let inFlight = 0;

export function beginQdiv0Request(): void {
	inFlight += 1;
}

export function endQdiv0Request(): void {
	inFlight = Math.max(0, inFlight - 1);
}

export function qdiv0RequestsInFlight(): number {
	return inFlight;
}
