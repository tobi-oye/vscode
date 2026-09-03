/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ResourceMap } from '../../../../base/common/map.js';
import { URI } from '../../../../base/common/uri.js';
import { parseFrontMatter, YamlNode, YamlParseError } from '../../../../base/common/yaml.js';
import { MCP } from './modelContextProtocol.js';

export interface IMcpSkillResourceCommitment {
	readonly resource?: MCP.SkillResourceRef;
	readonly frontmatter?: Readonly<Record<string, unknown>>;
}

export interface IMcpSkillCommitment {
	readonly uri: string;
	readonly frontmatter: Readonly<Record<string, unknown>>;
	readonly resources: readonly MCP.SkillResourceRef[] | typeof MCP.DYNAMIC_SKILL_RESOURCES;
}

/**
 * Content binding for skills served over MCP (SEP-2640).
 *
 * A skill's `resources` manifest is an integrity commitment: it enumerates
 * every file of the skill with the digest and byte length of each. The SEP
 * makes verification a host obligation — content that does not match the
 * entry it was promised by MUST NOT be used, whether it was corrupted,
 * tampered with, or merely went stale because the skill changed after the
 * listing was fetched.
 *
 * Verification has to happen where the bytes arrive, which is the
 * `mcp-resource://` filesystem provider: the model is handed a skill as a
 * file URI and reaches supporting files by relative path, so the read is the
 * only point every file of a skill passes through. Discovery records what a
 * server promised here; {@link McpResourceFilesystem} checks each read
 * against it.
 *
 * Nothing is fetched to populate this — the entries come from `skills/list`
 * and `skills/get` responses. The SEP forbids retrieving skill files ahead of
 * need, so a manifest is recorded at discovery and a file is only checked
 * once something asks to read it.
 */
export class McpSkillManifestRegistry {
	private readonly _byServer = new Map<string, ResourceMap<IMcpSkillResourceCommitment>>();

	/**
	 * Records the entries a server published, replacing whatever it published
	 * before: a re-listed skill whose files or frontmatter changed must not be
	 * verifiable against its previous commitment.
	 *
	 * `resolve` maps a skill URI as the server addresses it onto the
	 * `mcp-resource://` URI a read arrives as.
	 */
	public setForServer(definitionId: string, skills: Iterable<IMcpSkillCommitment>, resolve: (skillUri: string) => URI): void {
		const map = new ResourceMap<IMcpSkillResourceCommitment>();
		for (const skill of skills) {
			const skillUri = resolve(skill.uri);
			map.set(skillUri, { frontmatter: skill.frontmatter });
			if (skill.resources !== MCP.DYNAMIC_SKILL_RESOURCES) {
				for (const ref of skill.resources) {
					const resource = resolve(ref.uri);
					map.set(resource, { ...map.get(resource), resource: ref });
				}
			}
		}
		this._byServer.set(definitionId, map);
	}

	public deleteForServer(definitionId: string): void {
		this._byServer.delete(definitionId);
	}

	public retainServers(definitionIds: ReadonlySet<string>): void {
		for (const definitionId of this._byServer.keys()) {
			if (!definitionIds.has(definitionId)) {
				this._byServer.delete(definitionId);
			}
		}
	}

	/**
	 * The commitment made for a resource, or `undefined` for an ordinary MCP
	 * resource. Dynamic skill entry points still carry the published
	 * frontmatter even though they have no byte-level resource commitment.
	 */
	public get(resource: URI): IMcpSkillResourceCommitment | undefined {
		for (const map of this._byServer.values()) {
			const commitment = map.get(resource);
			if (commitment) {
				return commitment;
			}
		}
		return undefined;
	}
}

/**
 * The registry discovery writes to and the filesystem provider reads from.
 * Both live in this contribution and neither is a service, so they meet on a
 * module singleton rather than through the instantiation service; the class
 * is exported so tests can drive one in isolation.
 */
export const mcpSkillManifests = new McpSkillManifestRegistry();

/**
 * Verifies retrieved content against the commitment made for it, returning a
 * human-readable reason on failure and `undefined` when the content is good.
 *
 * Length is checked first: it is the cheaper of the two, and a truncated or
 * padded read is caught without hashing. A length mismatch is a verification
 * failure in its own right, equivalent to a digest mismatch, whether or not
 * the host goes on to compute the digest.
 */
export async function verifySkillResource(content: Uint8Array, ref: MCP.SkillResourceRef): Promise<string | undefined> {
	if (content.byteLength !== ref.size) {
		return `expected ${ref.size} bytes, got ${content.byteLength}`;
	}

	const expected = ref.digest.toLowerCase();
	if (!expected.startsWith('sha256:')) {
		// The SEP defines sha256 only. An unknown algorithm is not a mismatch
		// but it is not a verification either, so it cannot be treated as one.
		return `unsupported digest algorithm in "${ref.digest}"`;
	}

	const hashed = await crypto.subtle.digest('SHA-256', content);
	const actual = Array.from(new Uint8Array(hashed), byte => byte.toString(16).padStart(2, '0')).join('');
	if (`sha256:${actual}` !== expected) {
		return `expected digest ${expected}, got sha256:${actual}`;
	}

	return undefined;
}

/** Verifies that fetched `SKILL.md` frontmatter is exactly the entry's copy. */
export function verifySkillFrontmatter(content: Uint8Array, expected: Readonly<Record<string, unknown>>): string | undefined {
	const errors: YamlParseError[] = [];
	const document = parseFrontMatter(new TextDecoder().decode(content), errors);
	if (errors.length) {
		return `frontmatter could not be parsed (${errors[0].message})`;
	}
	if (document?.header?.type !== 'map') {
		return 'frontmatter is missing or is not a mapping';
	}
	return compareYamlValue(document.header, expected, 'frontmatter');
}

function compareYamlValue(actual: YamlNode, expected: unknown, path: string): string | undefined {
	if (Array.isArray(expected)) {
		if (actual.type !== 'sequence' || actual.items.length !== expected.length) {
			return `${path} differs from the published entry`;
		}
		for (let index = 0; index < expected.length; index++) {
			const failure = compareYamlValue(actual.items[index], expected[index], `${path}[${index}]`);
			if (failure) {
				return failure;
			}
		}
		return undefined;
	}

	if (expected !== null && typeof expected === 'object') {
		if (actual.type !== 'map') {
			return `${path} differs from the published entry`;
		}
		const expectedRecord = expected as Readonly<Record<string, unknown>>;
		const actualKeys = actual.properties.map(property => property.key.value);
		const expectedKeys = Object.keys(expectedRecord);
		if (actualKeys.length !== expectedKeys.length || expectedKeys.some(key => !actualKeys.includes(key))) {
			return `${path} fields differ from the published entry`;
		}
		for (const property of actual.properties) {
			const failure = compareYamlValue(property.value, expectedRecord[property.key.value], `${path}.${property.key.value}`);
			if (failure) {
				return failure;
			}
		}
		return undefined;
	}

	if (actual.type !== 'scalar') {
		return `${path} differs from the published entry`;
	}
	if (actual.format !== 'none') {
		return typeof expected === 'string' && actual.value === expected ? undefined : `${path} differs from the published entry`;
	}
	if (actual.value === '~') {
		return expected === null ? undefined : `${path} differs from the published entry`;
	}
	try {
		const primitive = JSON.parse(actual.value);
		if (primitive === null || typeof primitive === 'boolean' || typeof primitive === 'number') {
			return Object.is(primitive, expected) ? undefined : `${path} differs from the published entry`;
		}
	} catch {
		// Plain YAML strings are not necessarily JSON values.
	}
	return typeof expected === 'string' && actual.value === expected ? undefined : `${path} differs from the published entry`;
}
