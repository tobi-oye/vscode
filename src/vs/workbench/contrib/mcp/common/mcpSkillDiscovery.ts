/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { URI } from '../../../../base/common/uri.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { McpServer } from './mcpServer.js';
import { mcpSkillManifests } from './mcpSkillManifest.js';
import { logReservedSkillMetadata } from './mcpSkillMetadataNamespace.js';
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
	 * loading it; the filesystem provider performs that check at read time.
	 */
	readonly frontmatter: Readonly<Record<string, unknown>>;
	/**
	 * Complete enumeration of the skill's files with their digests and sizes,
	 * or {@link MCP.DYNAMIC_SKILL_RESOURCES} for a skill generated at read
	 * time, which cannot be content-bound. A manifest is recorded in
	 * {@link mcpSkillManifests} so that every read of one of these files is
	 * verified against it.
	 */
	readonly resources: readonly MCP.SkillResourceRef[] | typeof MCP.DYNAMIC_SKILL_RESOURCES;
	/** The server that served this skill, for provenance. */
	readonly server: IMcpServer;
}

export interface IMcpSkillDiscoveryResult {
	readonly skills: readonly IMcpDiscoveredSkill[];
	readonly cacheTtlMs: number | undefined;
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
): Promise<IMcpSkillDiscoveryResult> {
	if (!declaresSkillsExtension(server)) {
		mcpSkillManifests.deleteForServer(server.definition.id);
		return { skills: [], cacheTtlMs: undefined };
	}

	const capabilities = server.capabilities.get();
	if (capabilities !== undefined && !(capabilities & McpCapability.Resources)) {
		mcpSkillManifests.deleteForServer(server.definition.id);
		return { skills: [], cacheTtlMs: undefined };
	}

	let entries: readonly MCP.SkillEntry[];
	let cacheTtlMs: number | undefined;
	try {
		const result = await McpServer.callOn(server, handler => handler.listSkillsWithCacheMetadata(undefined, token), token);
		entries = result.skills;
		cacheTtlMs = result.ttlMs;
	} catch (err) {
		// A server that declared the extension is required to implement the
		// method, so this is a fault worth seeing rather than an expected
		// outcome.
		logService.warn(`[mcpSkillDiscovery] skills/list failed for ${server.definition.id}: ${err}`);
		mcpSkillManifests.deleteForServer(server.definition.id);
		return { skills: [], cacheTtlMs: undefined };
	}

	const skills: IMcpDiscoveredSkill[] = [];
	for (const entry of entries) {
		const skill = toDiscoveredSkill(server, entry, logService);
		if (skill) {
			skills.push(skill);
		}
	}

	// Record what the server committed to, so that reads of these files are
	// verified against it. This replaces the previous listing's manifests
	// wholesale: a skill whose files changed must not stay verifiable against
	// digests it no longer publishes.
	mcpSkillManifests.setForServer(
		server.definition.id,
		skills.map(skill => ({ uri: skill.skillUri, frontmatter: skill.frontmatter, resources: skill.resources })),
		skillUri => McpResourceURI.fromServer(server.definition, skillUri),
	);

	return { skills, cacheTtlMs };
}

export function retainSkillManifestsForServers(servers: readonly IMcpServer[]): void {
	mcpSkillManifests.retainServers(new Set(servers.map(server => server.definition.id)));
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

	// `resources` is required and has exactly two legal shapes. The marker is
	// what separates a skill that is deliberately unverifiable from a
	// malformed entry, so anything else is invalid and must not be loaded.
	const resources = validateSkillResources(entry.resources);
	if (resources === undefined) {
		logService.warn(`[mcpSkillDiscovery] skipping skill "${name}" from ${server.definition.id}: "resources" is neither a complete manifest nor "${MCP.DYNAMIC_SKILL_RESOURCES}"`);
		return undefined;
	}
	if (resources !== MCP.DYNAMIC_SKILL_RESOURCES) {
		warnIfOverSkillLimits(server, name, resources, logService);
	}

	// EXPERIMENT (experimental-ext-skills#126 item 4), non-production: report
	// `io.modelcontextprotocol/` keys carried in the entry's frontmatter
	// `metadata`. Log-only; the discovered skill is unaffected.
	logReservedSkillMetadata(entry.frontmatter, name, server.definition.label, logService);

	const description = entry.frontmatter?.description;
	return {
		uri: McpResourceURI.fromServer(server.definition, entry.uri),
		skillUri: entry.uri,
		name,
		description: typeof description === 'string' ? description : undefined,
		frontmatter: entry.frontmatter,
		resources,
		server,
	};
}

/**
 * Narrows an entry's `resources` to the two shapes the SEP allows, returning
 * `undefined` for anything else — no `resources` at all, some other value, or
 * a manifest carrying an entry that cannot be verified against. A manifest
 * that is missing a digest or a size is not a weaker commitment than one that
 * has them; it is one a host cannot act on, so it is rejected the same way.
 */
export function validateSkillResources(resources: MCP.SkillEntry['resources']): readonly MCP.SkillResourceRef[] | typeof MCP.DYNAMIC_SKILL_RESOURCES | undefined {
	if (resources === MCP.DYNAMIC_SKILL_RESOURCES) {
		return resources;
	}
	if (!Array.isArray(resources)) {
		return undefined;
	}
	for (const ref of resources) {
		if (!ref || typeof ref.uri !== 'string' || typeof ref.digest !== 'string' || !Number.isInteger(ref.size) || ref.size < 0) {
			return undefined;
		}
	}
	return resources;
}

/**
 * The SEP's per-skill limits are a floor on what a host supports, not a
 * ceiling it must enforce: a host MUST handle skills up to them and MAY go
 * further. An oversized skill is therefore still loaded, but it is a server
 * exceeding what it SHOULD serve, and `size` exists precisely so that this is
 * knowable from the entry alone, before any file is fetched.
 */
function warnIfOverSkillLimits(server: IMcpServer, name: string, resources: readonly MCP.SkillResourceRef[], logService: ILogService): void {
	const totalSize = resources.reduce((sum, ref) => sum + ref.size, 0);
	if (resources.length > MCP.SKILL_MAX_RESOURCES || totalSize > MCP.SKILL_MAX_TOTAL_SIZE) {
		logService.warn(`[mcpSkillDiscovery] skill "${name}" from ${server.definition.id} exceeds the per-skill limits: ${resources.length} files (max ${MCP.SKILL_MAX_RESOURCES}), ${totalSize} bytes (max ${MCP.SKILL_MAX_TOTAL_SIZE})`);
	}
}

/**
 * Whether a server is far enough along to be asked about skills without
 * starting it. `McpServer.callOn` starts a server as a side effect, so
 * discovery must not reach servers the user has not already brought up.
 */
export function isServerRunning(server: IMcpServer): boolean {
	return McpConnectionState.isRunning(server.connectionState.get());
}
