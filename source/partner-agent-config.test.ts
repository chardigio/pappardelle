import {test, expect} from 'bun:test';
import {
	isPartnerAgentName,
	validatePartnerAgents as validatePartners,
} from './partner-agent-config.ts';
import {WHOLE_CONFIG} from './config-checks.ts';
import {configErrorText} from './config-errors.ts';

const REFERENCES = {
	agentProfiles: new Set(['claude', 'codex']),
	workspaceAware: true,
};
const validatePartnerAgents = (agents: unknown) =>
	validatePartners(agents, REFERENCES, WHOLE_CONFIG).map(error =>
		configErrorText(error),
	);

test('no agents key validates (off by default)', () => {
	expect(validatePartnerAgents(undefined)).toEqual([]);
});

test('validatePartnerAgents accepts a normal agent and an attach agent', () => {
	expect(
		validatePartnerAgents({
			reviewer: {
				emoji: '🔍',
				agent_profile: 'codex',
				initialization_command: '/review-queue',
			},
			trotbot: {attach: {socket: 'trotbot', session: 'trotbot'}},
			scribe: {},
		}),
	).toEqual([]);
});

test('validatePartnerAgents rejects a non-object map', () => {
	expect(validatePartnerAgents(['a'])).toEqual(['agents: must be an object']);
});

test('validatePartnerAgents rejects names that could collide with a space', () => {
	const errors = validatePartnerAgents({
		main: {},
		'STA-1': {},
		'has space': {},
	});
	expect(errors.some(error => error.startsWith('agents.main:'))).toBe(true);
	expect(errors.some(error => error.startsWith('agents.STA-1:'))).toBe(true);
	expect(errors.some(error => error.startsWith('agents."has space":'))).toBe(
		true,
	);
});

test('validatePartnerAgents checks field types and profile references', () => {
	const errors = validatePartnerAgents({
		a: {emoji: 3},
		b: {agent_profile: 'nope'},
		c: {initialization_command: 7},
		d: 'x',
	});
	expect(errors.includes('agents.a.emoji: must be a string')).toBe(true);
	expect(
		errors.includes(
			'agents.b.agent_profile: agent profile "nope" not found in agent_profiles',
		),
	).toBe(true);
	expect(
		errors.includes('agents.c.initialization_command: must be a string'),
	).toBe(true);
	expect(errors.includes('agents.d: must be an object')).toBe(true);
});

test('validatePartnerAgents rejects a half-set or mixed attach', () => {
	const errors = validatePartnerAgents({
		a: {attach: {socket: 'x'}},
		b: {attach: {socket: 'x', session: 'y'}, agent_profile: 'codex'},
		c: {attach: 'x'},
		d: {
			attach: {socket: 'x', session: 'y'},
			initialization_command: '/go',
		},
	});
	expect(
		errors.includes('agents.a.attach.session: required non-empty string'),
	).toBe(true);
	// The program that starts an attach agent reads its profile's flags.
	expect(errors.some(error => error.startsWith('agents.b'))).toBe(false);
	expect(errors.includes('agents.c.attach: must be an object')).toBe(true);
	expect(
		errors.includes(
			'agents.d.initialization_command: does not apply to an attach agent',
		),
	).toBe(true);
});

test('an instructions file is one path, for a launched partner only', () => {
	const errors = (agent: Record<string, unknown>) =>
		validatePartnerAgents({bot: agent});
	expect(errors({instructions_file: '~/notes/bot.md'})).toEqual([]);
	for (const instructions_file of ['', ' ', 'a.md\nb.md'])
		expect(errors({instructions_file})).toEqual([
			'agents.bot.instructions_file: must be a path on one line',
		]);
	expect(
		errors({
			instructions_file: 'bot.md',
			attach: {socket: 'bot', session: 'bot'},
		}),
	).toEqual([
		'agents.bot.instructions_file: does not apply to an attach agent',
	]);
});

test('isPartnerAgentName only takes lowercase slugs other than main', () => {
	expect(isPartnerAgentName('trotbot')).toBe(true);
	expect(isPartnerAgentName('code-review_2')).toBe(true);
	expect(isPartnerAgentName('main')).toBe(false);
	expect(isPartnerAgentName('STA-12')).toBe(false);
	expect(isPartnerAgentName('9lives')).toBe(false);
	expect(isPartnerAgentName('')).toBe(false);
});
