/**
 * Leave a socket file at `socketPath` that nothing listens on, as a process
 * killed while it listened does.
 */
export async function leaveStaleSocket(socketPath: string): Promise<void> {
	const killed = Bun.spawn(
		[
			process.execPath,
			'-e',
			`require('node:net').createServer().listen(process.argv[1], () => console.log('listening'))`,
			socketPath,
		],
		{stdin: 'ignore', stdout: 'pipe', stderr: 'inherit'},
	);
	await killed.stdout.getReader().read();
	killed.kill('SIGKILL');
	await killed.exited;
}
