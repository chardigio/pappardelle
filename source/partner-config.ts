// Writing a partner agent's entry under `agents:` into one config file, for
// the sous-chef setting partners up with the chef. Plans the edit from the
// layers the config repository read; the caller writes it.

import path from 'node:path';
import {isMap, isScalar, parseDocument} from 'yaml';
import {
	LOCAL_CONFIG_LABEL,
	parseConfigLayer,
	PROJECT_CONFIG_LABEL,
	type ConfigLayerFile,
} from './config.ts';
import {thrownConfigErrors, type ConfigError} from './config-errors.ts';
import {loadOf, type ConfigRead} from './config-repository.ts';
import type {ConfigFileWrite} from './config-write.ts';
import {
	isPartnerAgentName,
	type PartnerAgentAttach,
} from './partner-agent-config.ts';

/** The files a partner may be written to: `agents:` belongs to one repo, so never the home file. */
export type PartnerLayer = 'local' | 'project';

export const PARTNER_LAYER_LABELS: Record<PartnerLayer, string> = {
	local: LOCAL_CONFIG_LABEL,
	project: PROJECT_CONFIG_LABEL,
};

export type PartnerEntry = {
	description: string;
	emoji?: string;
	agent_profile?: string;
	initialization_command?: string;
	attach?: PartnerAgentAttach;
};

export type PartnerAddPlan =
	| {kind: 'write'; write: ConfigFileWrite; replaced: boolean; label: string}
	| {kind: 'invalid-name'}
	/** Another file defines it, and the files deep-merge, so a replace here would mix the two. */
	| {kind: 'other-layer'; label: string}
	| {kind: 'no-project-config'}
	| {kind: 'invalid-config'; errors: ConfigError[]};

export type PartnerRemovePlan =
	| {
			kind: 'write';
			writes: ConfigFileWrite[];
			labels: string[];
			/** The home file still defines it, so it stays configured. */
			stillIn: string | undefined;
	  }
	| {kind: 'not-found'}
	/** Only the home file defines it, which every repo reads. */
	| {kind: 'home-only'; label: string};

function definesPartner(file: ConfigLayerFile, name: string): boolean {
	if (file.kind !== 'read') return false;
	const agents = file.layer?.['agents'];
	return (
		typeof agents === 'object' && agents !== null && Object.hasOwn(agents, name)
	);
}

function entryNode(entry: PartnerEntry): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries({
			description: entry.description,
			emoji: entry.emoji,
			agent_profile: entry.agent_profile,
			initialization_command: entry.initialization_command,
			attach: entry.attach,
		}).filter(([, value]) => value !== undefined),
	);
}

/**
 * `agents.<name>` set to the entry in the target file, keeping the file's
 * comments and order, and refused unless the config would still load.
 */
export function planPartnerAdd(
	read: ConfigRead,
	options: {
		name: string;
		layer: PartnerLayer;
		entry: PartnerEntry;
		/** Where a missing local file is created: the main checkout's root. */
		mainRoot: string;
	},
): PartnerAddPlan {
	const {name, layer, entry, mainRoot} = options;
	if (!isPartnerAgentName(name)) return {kind: 'invalid-name'};
	const label = PARTNER_LAYER_LABELS[layer];
	const other = read.layers.find(
		file => file.label !== label && definesPartner(file, name),
	);
	if (other) return {kind: 'other-layer', label: other.label};
	const target = read.layers.find(file => file.label === label);
	if (!target) return {kind: 'no-project-config'};
	if (target.kind === 'invalid')
		return {kind: 'invalid-config', errors: target.errors};
	if (target.kind === 'missing' && layer === 'project')
		return {kind: 'no-project-config'};

	const filePath =
		target.kind === 'read' ? target.path : path.join(mainRoot, label);
	const document = parseDocument(target.kind === 'read' ? target.content : '');
	const replaced = definesPartner(target, name);
	const agents = document.get('agents', true);
	// `agents:` with nothing under it, as deleting the last partner by hand leaves it.
	if (isScalar(agents) && agents.value === null)
		document.set('agents', document.createNode({}));
	else if (agents !== undefined && !isMap(agents))
		return {
			kind: 'invalid-config',
			errors: [
				{
					file: label,
					path: ['agents'],
					message: 'must be a map of partner agents',
				},
			],
		};
	// These are written by hand, not by this tool, so a replace keeps them. An
	// attach partner takes no instructions file.
	const byHand = entry.attach
		? ['automations']
		: ['instructions_file', 'automations'];
	const kept = byHand.map(
		key => [key, document.getIn(['agents', name, key], true)] as const,
	);
	document.setIn(['agents', name], document.createNode(entryNode(entry)));
	for (const [key, node] of kept)
		if (node !== undefined) document.setIn(['agents', name, key], node);
	const map = document.get('agents', true);
	if (isMap(map)) map.flow = false;
	const content = document.toString();

	let edited: ConfigLayerFile;
	try {
		edited = {
			kind: 'read',
			label,
			path: filePath,
			content,
			layer: parseConfigLayer(label, content),
		};
	} catch (error) {
		return {
			kind: 'invalid-config',
			errors: thrownConfigErrors(error, label),
		};
	}

	const load = loadOf({
		scope: read.scope,
		layers: read.layers.map(file => (file === target ? edited : file)),
	});
	if (load.kind === 'invalid')
		return {kind: 'invalid-config', errors: load.errors};
	return {
		kind: 'write',
		write: {path: filePath, content},
		replaced,
		label,
	};
}

/** `agents.<name>` taken out of every repo file that has it, and an emptied `agents:` with it. */
export function planPartnerRemove(
	read: ConfigRead,
	name: string,
): PartnerRemovePlan {
	const repoLabels = new Set(Object.values(PARTNER_LAYER_LABELS));
	const defining = read.layers.filter(file => definesPartner(file, name));
	const writes: ConfigFileWrite[] = [];
	const labels: string[] = [];
	for (const file of defining) {
		if (file.kind !== 'read' || !repoLabels.has(file.label)) continue;
		const document = parseDocument(file.content);
		document.deleteIn(['agents', name]);
		const agents = document.get('agents');
		if (isMap(agents) && agents.items.length === 0) document.delete('agents');
		// A file left with nothing in it reads as no layer, where yaml would write {}.
		const {contents} = document;
		const empty = isMap(contents) && contents.items.length === 0;
		writes.push({path: file.path, content: empty ? '' : document.toString()});
		labels.push(file.label);
	}

	const home = defining.find(file => !repoLabels.has(file.label));
	if (writes.length > 0)
		return {kind: 'write', writes, labels, stillIn: home?.label};
	return home ? {kind: 'home-only', label: home.label} : {kind: 'not-found'};
}
