/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { URI } from '../../../../base/common/uri.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { McpServer } from './mcpServer.js';
import { IMcpServer, McpCapability, McpResourceURI } from './mcpTypes.js';
import { MCP } from './modelContextProtocol.js';

/**
 * Discovery of Agent Skills served over MCP, per the Skills Extension
 * convention (SEP-2640).
 *
 * A skill is a directory of files (minimally a `SKILL.md`) exposed as MCP
 * resources under the `skill://` scheme:
 *
 *     skill://<skill-path>/SKILL.md
 *     skill://<skill-path>/<file-path>
 *
 * The final segment of `<skill-path>` is the skill's name, so the name is
 * recoverable from the URI without reading frontmatter.
 *
 * This module only *discovers* skills and maps their URIs into the
 * `mcp-resource://` scheme. Reading them needs no code of its own:
 * `McpResourceFilesystem` already registers `mcp-resource://` with
 * `IFileService`, so an `mcp-resource://` URI is readable by any existing
 * consumer — including the frontmatter parser and the model-facing skill
 * tool — and each read routes to an MCP `resources/read` call.
 */

/** Well-known enumeration resource defined by the Skills Extension. */
export const MCP_SKILL_INDEX_URI = 'skill://index.json';

const SKILL_URI_PREFIX = 'skill://';
const SKILL_MD_SUFFIX = '/SKILL.md';

/**
 * The extension identifier a server advertises under `capabilities.extensions`
 * to declare Skills Extension support.
 */
export const MCP_SKILLS_CAPABILITY = 'io.modelcontextprotocol/skills';

/** A skill discovered on a connected MCP server. */
export interface IMcpDiscoveredSkill {
	/**
	 * The skill's `SKILL.md` addressed in the `mcp-resource://` scheme, ready
	 * to hand to `IFileService`. Reading it performs an MCP `resources/read`.
	 */
	readonly uri: URI;
	/** The original `skill://…/SKILL.md` URI, as the server addresses it. */
	readonly skillUri: string;
	/** Final segment of `<skill-path>`; equals the frontmatter `name`. */
	readonly name: string;
	/** Frontmatter description, when the discovery source supplied one. */
	readonly description: string | undefined;
	/** The server that served this skill, for provenance in the UI. */
	readonly server: IMcpServer;
}

/**
 * Shape of an entry in the `skill://index.json` resource.
 *
 * Two wire shapes exist in the wild and both are accepted:
 *
 *  - **Current** (as served by the Hugging Face MCP server): `url` plus a
 *    nested `frontmatter` object carrying `name`/`description`, and a
 *    `digest`. No `type` discriminator.
 *  - **Earlier draft**: top-level `name`/`description` and a required
 *    `type` of `"skill-md"` or `"mcp-resource-template"`, with `digest`
 *    omitted.
 *
 * Reading `frontmatter` first and falling back to the top-level fields
 * covers both without needing to detect a version.
 */
interface ISkillIndexEntry {
	readonly name?: string;
	readonly type?: string;
	readonly description?: string;
	readonly url?: string;
	readonly digest?: string;
	readonly frontmatter?: { readonly name?: string; readonly description?: string };
	/**
	 * Present on entries distributed only as an archive. Those have no
	 * `url` to a `SKILL.md` and are skipped — unpacking a server-provided
	 * archive is out of scope here.
	 */
	readonly archives?: readonly unknown[];
}

interface ISkillIndex {
	readonly skills?: readonly ISkillIndexEntry[];
}

/**
 * Extracts the skill name from a `skill://<skill-path>/SKILL.md` URI.
 *
 * Per the convention the last `<skill-path>` segment is the skill name, so
 * `skill://acme/billing/refunds/SKILL.md` yields `refunds`. Returns
 * `undefined` for URIs that are not a skill entry point.
 */
export function skillNameFromUri(uri: string): string | undefined {
	if (!uri.startsWith(SKILL_URI_PREFIX) || !uri.endsWith(SKILL_MD_SUFFIX)) {
		return undefined;
	}
	const skillPath = uri.slice(SKILL_URI_PREFIX.length, uri.length - SKILL_MD_SUFFIX.length);
	const name = skillPath.split('/').pop();
	return name || undefined;
}

/**
 * Whether the server declared the Skills Extension in its initialize result.
 *
 * This is a positive signal only. The extension makes enumeration optional and
 * forbids treating an absent index as proof a server has no skills, so
 * discovery is attempted regardless of what this returns.
 */
export function declaresSkillsExtension(server: IMcpServer): boolean {
	const capabilities = server.connection.get()?.handler.get()?.capabilities;
	const extensions = (capabilities as { extensions?: Record<string, unknown> } | undefined)?.extensions;
	return !!extensions && Object.prototype.hasOwnProperty.call(extensions, MCP_SKILLS_CAPABILITY);
}

/**
 * Discovers the skills served by a single MCP server.
 *
 * Two discovery mechanisms are defined by the extension, and a server may
 * support either or both, so both are attempted and their results merged:
 *
 *  1. `skill://index.json` — the well-known enumeration resource. Read
 *     directly rather than via `resources/list`, since a server may serve it
 *     without listing it.
 *  2. `resources/list` — any listed resource whose URI matches
 *     `skill://…/SKILL.md`.
 *
 * Neither is required. A server that exposes neither still serves skills that
 * are readable by URI; those simply cannot be discovered here, which is why
 * callers must not treat an empty result as "this server has no skills".
 *
 * Failures are logged and swallowed: a server that does not implement the
 * extension answers the index read with an error, and that is an expected,
 * uninteresting outcome rather than a fault.
 */
export async function discoverSkillsFromServer(
	server: IMcpServer,
	logService: ILogService,
	token: CancellationToken,
): Promise<IMcpDiscoveredSkill[]> {
	const capabilities = server.capabilities.get();
	if (capabilities !== undefined && !(capabilities & McpCapability.Resources)) {
		return [];
	}

	const byName = new Map<string, IMcpDiscoveredSkill>();
	const add = (skillUri: string, description: string | undefined) => {
		const name = skillNameFromUri(skillUri);
		if (!name || byName.has(name)) {
			return;
		}
		byName.set(name, {
			uri: McpResourceURI.fromServer(server.definition, skillUri),
			skillUri,
			name,
			description,
			server,
		});
	};

	const [index, listed] = await Promise.all([
		readSkillIndex(server, logService, token),
		listSkillResources(server, logService, token),
	]);

	// Index entries first: they carry the server's own description text and
	// are the authoritative record of what it considers a skill.
	for (const entry of index) {
		// `mcp-resource-template` entries describe a parameterized namespace
		// rather than a concrete skill. They need the completion API to
		// resolve, so they are not materialized here. Entries with no `type`
		// at all are concrete skills under the current wire shape.
		if (entry.type === 'mcp-resource-template') {
			continue;
		}
		// Archive-only entries carry no `SKILL.md` URL to read.
		if (!entry.url) {
			continue;
		}
		add(entry.url, entry.frontmatter?.description ?? entry.description);
	}
	for (const resource of listed) {
		add(resource.uri, resource.description);
	}

	return [...byName.values()];
}

async function readSkillIndex(
	server: IMcpServer,
	logService: ILogService,
	token: CancellationToken,
): Promise<readonly ISkillIndexEntry[]> {
	try {
		const result = await McpServer.callOn(server, handler => handler.readResource({ uri: MCP_SKILL_INDEX_URI }, token), token);
		const contents = result.contents.find((c): c is MCP.TextResourceContents => 'text' in c);
		if (!contents) {
			return [];
		}
		const parsed = JSON.parse(contents.text) as ISkillIndex;
		return parsed.skills ?? [];
	} catch (err) {
		// Expected for servers that do not implement the extension.
		logService.trace(`[mcpSkillDiscovery] no skill index for ${server.definition.id}: ${err}`);
		return [];
	}
}

async function listSkillResources(
	server: IMcpServer,
	logService: ILogService,
	token: CancellationToken,
): Promise<readonly MCP.Resource[]> {
	try {
		const resources = await McpServer.callOn(server, handler => handler.listResources(undefined, token), token);
		return resources.filter(r => skillNameFromUri(r.uri) !== undefined);
	} catch (err) {
		logService.trace(`[mcpSkillDiscovery] resources/list failed for ${server.definition.id}: ${err}`);
		return [];
	}
}
