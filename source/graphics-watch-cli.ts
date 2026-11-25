import process from 'node:process';
import {
	GraphicsSpotter,
	graphicsPauseTmux,
	pauseHiddenPane,
	resumeSessionPanes,
	watchSession,
	type GraphicsPauseTmux,
} from './graphics-pause.ts';

// A pane streaming graphics while shown sends them many times a second, so
// whether its space is still shown is asked at most this often.
const CHECK_INTERVAL_MS = 500;

async function watch(pane: string, tmux: GraphicsPauseTmux): Promise<void> {
	const spotter = new GraphicsSpotter();
	let checkedAt = 0;
	for await (const chunk of process.stdin) {
		if (!spotter.feed(chunk as Uint8Array)) continue;
		if (Date.now() - checkedAt < CHECK_INTERVAL_MS) continue;
		checkedAt = Date.now();
		// While this waits, tmux holds the pane's output in the pipe.
		await pauseHiddenPane(pane, tmux).catch(() => false);
	}
}

const [command, socket, target] = process.argv.slice(2);
if (socket && target) {
	const tmux = graphicsPauseTmux(socket);
	switch (command ?? '') {
		case 'watch': {
			await watch(target, tmux);
			break;
		}

		case 'resume': {
			await resumeSessionPanes(target, tmux);
			break;
		}

		case 'session': {
			await watchSession(target, socket, tmux);
			break;
		}

		default: {
			process.exitCode = 1;
		}
	}
} else process.exitCode = 1;
