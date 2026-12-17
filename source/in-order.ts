/** Runs each task once the one before it has settled, whether or not that one failed. */
export function inOrder(): <T>(task: () => Promise<T>) => Promise<T> {
	let previous: Promise<unknown> = Promise.resolve();
	return async task => {
		const next = previous.then(task);
		previous = next.catch(() => undefined);
		return next;
	};
}
