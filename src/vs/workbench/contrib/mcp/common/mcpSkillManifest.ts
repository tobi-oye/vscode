/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ResourceMap } from '../../../../base/common/map.js';
import { URI } from '../../../../base/common/uri.js';
import { MCP } from './modelContextProtocol.js';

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
	private readonly _byServer = new Map<string, ResourceMap<MCP.SkillResourceRef>>();

	/**
	 * Records the manifests a server published, replacing whatever it
	 * published before: a re-listed skill whose files changed must not be
	 * verifiable against its previous digests.
	 *
	 * `resolve` maps a skill URI as the server addresses it onto the
	 * `mcp-resource://` URI a read arrives as.
	 */
	public setForServer(definitionId: string, manifests: Iterable<readonly MCP.SkillResourceRef[]>, resolve: (skillUri: string) => URI): void {
		const map = new ResourceMap<MCP.SkillResourceRef>();
		for (const manifest of manifests) {
			for (const ref of manifest) {
				map.set(resolve(ref.uri), ref);
			}
		}
		this._byServer.set(definitionId, map);
	}

	public deleteForServer(definitionId: string): void {
		this._byServer.delete(definitionId);
	}

	/**
	 * The commitment made for a resource, or `undefined` when none was — an
	 * ordinary MCP resource, or a file of a skill whose `resources` is
	 * {@link MCP.DYNAMIC_SKILL_RESOURCES} and so carries no integrity at all.
	 */
	public get(resource: URI): MCP.SkillResourceRef | undefined {
		for (const map of this._byServer.values()) {
			const ref = map.get(resource);
			if (ref) {
				return ref;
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
