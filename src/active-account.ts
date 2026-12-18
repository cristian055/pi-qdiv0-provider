/** The account selected for later calls. Lives in memory only; it is never written to disk. */
export interface Qdiv0ActiveAccount {
	get(): string | undefined;
	set(id: string | undefined): void;
}

let activeAccountId: string | undefined;

export const qdiv0ActiveAccount: Qdiv0ActiveAccount = {
	get: () => activeAccountId,
	set: (id) => {
		const trimmed = id?.trim();
		activeAccountId = trimmed ? trimmed : undefined;
	},
};
