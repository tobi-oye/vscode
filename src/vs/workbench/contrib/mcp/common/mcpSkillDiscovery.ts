/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { URI } from '../../../../base/common/uri.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { McpServer } from './mcpServer.js';
import { IMcpServer, McpCapability, McpConnectionState, McpResourceURI } from './mcpTypes.js';
import { MCP } from './modelContextProtocol.js';

/**
 * Discovery of Agent Skills served over MCP, per the Skills Extension
 * (SEP-2640).
 *
 * A skill is a directory of files (minimally a `SKILL.md`) exposed as MCP
 * resources, conventionally under the `skill://` scheme:
 *
 *     skill://<skill-path>/SKILL.md
 *     skill://<skill-path>/<file-path>
 *
 * A server declaring the extension enumerates its skills with `skills/list`
 * and answers for any single skill — listed or not — with `skills/get`.
 *
 * This module only *discovers* skills and maps their URIs into the
 * `mcp-resource://` scheme. Reading them needs no code of its own:
 * `McpResourceFilesystem` already registers `mcp-resource://` with
 * `IFileService`, so an `mcp-resource://` URI is readable by any existing
 * consumer and each read routes to an MCP `resources/read` call.
 */

const SKILL_MD_SUFFIX = '/SKILL.md';

/** A skill discovered on a connected MCP server. */
export interface IMcpDiscoveredSkill {
	/**
	 * The skill's `SKILL.md` addressed in the `mcp-resource://` scheme, ready
	 * to hand to `IFileService`. Reading it performs an MCP `resources/read`.
	 */
	readonly uri: URI;
	/** The original `SKILL.md` URI, as the server addresses it. */
	readonly skillUri: string;
	/** The skill's name, from the entry's frontmatter. */
	readonly name: string;
	/** Frontmatter description. */
	readonly description: string | undefined;
	/**
	 * The entry's verbatim `SKILL.md` frontmatter. Hosts must compare this
	 * field-by-field against the frontmatter of the fetched `SKILL.md` before
	 * loading it; nothing does so yet.
	 */
	readonly frontmatter: Readonly<Record<string, unknown>>;
	/**
	 * Complete enumeration of the skill's files with their digests, when the
	 * server published one. Absent for dynamically generated skills, which
	 * cannot be content-bound. Nothing verifies these yet.
	 */
	readonly resources: readonly MCP.SkillResourceRef[] | undefined;
	/** The server that served this skill, for provenance. */
	readonly server: IMcpServer;
}

/**
 * Extracts the skill name from a `<skill-path>/SKILL.md` URI.
 *
 * Per the convention the last `<skill-path>` segment is the skill name, so
 * `skill://acme/billing/refunds/SKILL.md` yields `refunds`. Works for any
 * scheme — the SEP privileges none, and a server may serve skills under a
 * scheme native to its domain. Returns `undefined` for URIs that are not a
 * skill entry point.
 *
 * This is a consistency check on a URI already known to be a skill's, never
 * a test of whether some resource *is* a skill: identity comes from a
 * `skills/list` entry or a `skills/get` answer, and a host must not conclude
 * a resource is a skill from the shape of its URI.
 */
export function skillNameFromUri(uri: string): string | undefined {
	const schemeEnd = uri.indexOf('://');
	if (schemeEnd === -1 || !uri.endsWith(SKILL_MD_SUFFIX)) {
		return undefined;
	}
	const skillPath = uri.slice(schemeEnd + '://'.length, uri.length - SKILL_MD_SUFFIX.length);
	const name = skillPath.split('/').pop();
	return name || undefined;
}

/**
 * Whether the server declared the Skills Extension in its initialize result.
 *
 * This gates discovery. The SEP makes enumeration optional but support itself
 * explicit: a server that has not declared the extension has not committed to
 * `skills/list`, and probing one anyway means every connected server takes
 * speculative traffic on every context rebuild.
 */
export function declaresSkillsExtension(server: IMcpServer): boolean {
	const extensions = server.connection.get()?.handler.get()?.capabilities?.extensions;
	return extensions?.[MCP.SKILLS_EXTENSION_NAME] !== undefined;
}

/**
 * Discovers the skills served by a single MCP server.
 *
 * An empty result never means "this server has no skills": a listing may be
 * empty or partial by design, and any skill remains readable by URI and
 * retrievable through `skills/get`.
 */
export async function discoverSkillsFromServer(
	server: IMcpServer,
	logService: ILogService,
	token: CancellationToken,
): Promise<IMcpDiscoveredSkill[]> {
	if (!declaresSkillsExtension(server)) {
		return [];
	}

	const capabilities = server.capabilities.get();
	if (capabilities !== undefined && !(capabilities & McpCapability.Resources)) {
		return [];
	}

	let entries: readonly MCP.SkillEntry[];
	try {
		entries = await McpServer.callOn(server, handler => handler.listSkills(undefined, token), token);
	} catch (err) {
		// A server that declared the extension is required to implement the
		// method, so this is a fault worth seeing rather than an expected
		// outcome.
		logService.warn(`[mcpSkillDiscovery] skills/list failed for ${server.definition.id}: ${err}`);
		return [];
	}

	const skills: IMcpDiscoveredSkill[] = [];
	for (const entry of entries) {
		const skill = toDiscoveredSkill(server, entry, logService);
		if (skill) {
			skills.push(skill);
		}
	}
	return skills;
}

function toDiscoveredSkill(
	server: IMcpServer,
	entry: MCP.SkillEntry,
	logService: ILogService,
): IMcpDiscoveredSkill | undefined {
	const name = entry.frontmatter?.name;
	if (!entry.uri || typeof name !== 'string' || !name) {
		logService.warn(`[mcpSkillDiscovery] skipping entry with no uri or frontmatter name from ${server.definition.id}`);
		return undefined;
	}

	// The SEP requires the final `<skill-path>` segment to equal the
	// frontmatter name, which is what makes the name readable off the URI.
	// A server that breaks it is still usable — the entry is authoritative —
	// but it is worth surfacing.
	const nameFromUri = skillNameFromUri(entry.uri);
	if (nameFromUri !== undefined && nameFromUri !== name) {
		logService.warn(`[mcpSkillDiscovery] skill "${name}" from ${server.definition.id} is served at ${entry.uri}, whose final path segment is "${nameFromUri}"`);
	}

	const description = entry.frontmatter?.description;
	return {
		uri: McpResourceURI.fromServer(server.definition, entry.uri),
		skillUri: entry.uri,
		name,
		description: typeof description === 'string' ? description : undefined,
		frontmatter: entry.frontmatter,
		resources: entry.resources,
		server,
	};
}

/**
 * Whether a server is far enough along to be asked about skills without
 * starting it. `McpServer.callOn` starts a server as a side effect, so
 * discovery must not reach servers the user has not already brought up.
 */
export function isServerRunning(server: IMcpServer): boolean {
	return McpConnectionState.isRunning(server.connectionState.get());
}
