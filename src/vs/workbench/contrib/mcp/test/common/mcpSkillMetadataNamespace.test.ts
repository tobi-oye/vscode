/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { observableValue } from '../../../../../base/common/observable.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { ContributionEnablementState } from '../../../chat/common/enablement.js';
import { discoverSkillsFromServer, validateSkillResources } from '../../common/mcpSkillDiscovery.js';
import { mcpSkillManifests, verifySkillFrontmatter } from '../../common/mcpSkillManifest.js';
import { McpServerRequestHandler } from '../../common/mcpServerRequestHandler.js';
import { IMcpServer, IMcpServerConnection, McpCapability, McpConnectionState, McpServerCacheState } from '../../common/mcpTypes.js';
import { EXPERIMENT_LOG_TAG, EXPERIMENTAL_TEST_MARKER_KEY, EXPERIMENTAL_TEST_MARKER_VALUE, inspectReservedSkillMetadata, logReservedSkillMetadata } from '../../common/mcpSkillMetadataNamespace.js';
import { MCP } from '../../common/modelContextProtocol.js';

/**
 * EXPERIMENT (experimental-ext-skills#126, item 4) — non-production.
 *
 * The four required cases for a host receiving a `skills/list` entry whose
 * frontmatter `metadata` may carry keys under the `io.modelcontextprotocol/`
 * prefix. Each case checks three things: the entry is discoverable, the
 * detector's deterministic log output, and that the fetched `SKILL.md` still
 * passes the SEP's field-by-field frontmatter identity check (the gate on
 * loading), i.e. the key does not break the host's loading path.
 */
suite('MCP Skill Metadata Namespace (experiment #126 item 4)', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	class CapturingLogService extends NullLogService {
		readonly lines: string[] = [];
		override trace(message: string): void { this.lines.push(`[trace] ${message}`); }
		override debug(message: string): void { this.lines.push(`[debug] ${message}`); }
		override info(message: string): void { this.lines.push(`[info] ${message}`); }
		override warn(message: string): void { this.lines.push(`[warn] ${message}`); }
	}

	const serverLabel = 'skills-over-mcp-demo';

	/** Builds a SKILL.md as the server serves it, from a frontmatter object. */
	function skillMd(frontmatter: { name: string; description: string; metadata?: Record<string, string> }): Uint8Array {
		let yaml = `---\nname: ${frontmatter.name}\ndescription: ${frontmatter.description}\n`;
		if (frontmatter.metadata) {
			yaml += 'metadata:\n';
			for (const [key, value] of Object.entries(frontmatter.metadata)) {
				yaml += `  ${key}: "${value}"\n`;
			}
		}
		yaml += `---\n\n# ${frontmatter.name}\n`;
		return new TextEncoder().encode(yaml);
	}

	function entryFor(frontmatter: MCP.SkillEntry['frontmatter']): MCP.SkillEntry {
		const uri = `skill://${frontmatter.name}/SKILL.md`;
		return { uri, frontmatter, resources: [{ uri, digest: 'sha256:0000', size: 1 }] };
	}

	suite('case 1: io.modelcontextprotocol/test-marker is present', () => {
		// Exact experimental frontmatter, as served by the demo server's
		// `namespace-detection-demo` fixture.
		const fixtureBytes = new TextEncoder().encode(
			'---\n' +
			'name: namespace-detection-demo\n' +
			'description: Demonstrates transport of MCP-reserved Agent Skills metadata.\n' +
			'metadata:\n' +
			'  io.modelcontextprotocol/test-marker: "detected-by-vscode"\n' +
			'---\n' +
			'\n# Namespace Detection Demo\n'
		);
		const entry = entryFor({
			name: 'namespace-detection-demo',
			description: 'Demonstrates transport of MCP-reserved Agent Skills metadata.',
			metadata: { 'io.modelcontextprotocol/test-marker': 'detected-by-vscode' },
		});

		test('skill discovery succeeds', () => {
			assert.notStrictEqual(validateSkillResources(entry.resources), undefined);
			assert.strictEqual(entry.frontmatter.name, 'namespace-detection-demo');
		});

		test('the marker is detected and logged deterministically', () => {
			const log = new CapturingLogService();
			const inspection = logReservedSkillMetadata(entry.frontmatter, entry.frontmatter.name as string, serverLabel, log);
			assert.strictEqual(inspection.testMarkerDetected, true);
			assert.deepStrictEqual(inspection.ignoredReservedKeys, []);
			assert.deepStrictEqual(log.lines, [
				`[info] ${EXPERIMENT_LOG_TAG} ${EXPERIMENTAL_TEST_MARKER_KEY} detected on skill "namespace-detection-demo" from "${serverLabel}" (value "${EXPERIMENTAL_TEST_MARKER_VALUE}")`,
			]);
		});

		test('the skill can still be loaded: fetched frontmatter matches the entry field-by-field', () => {
			// The slash-containing key must survive VS Code's own YAML parser
			// and compare equal to the JSON form carried by the listing.
			assert.strictEqual(verifySkillFrontmatter(fixtureBytes, entry.frontmatter), undefined);
		});

		test('the host still rejects a drifted marker value on load', () => {
			// Not a feature of the experiment — it shows the key takes part in
			// the SEP's identity check like any other frontmatter field.
			const drifted = entryFor({ ...entry.frontmatter, metadata: { 'io.modelcontextprotocol/test-marker': 'something-else' } } as MCP.SkillEntry['frontmatter']);
			const failure = verifySkillFrontmatter(fixtureBytes, drifted.frontmatter);
			assert.ok(failure?.includes('frontmatter.metadata.io.modelcontextprotocol/test-marker'), failure);
		});
	});

	suite('case 2: only com.example/test-marker is present', () => {
		const frontmatter = {
			name: 'vendor-only',
			description: 'Carries only a vendor-namespaced metadata key.',
			metadata: { 'com.example/test-marker': 'detected-by-vscode' },
		};

		test('skill discovery succeeds and the MCP-specific detector does not activate', () => {
			const log = new CapturingLogService();
			const inspection = logReservedSkillMetadata(frontmatter, frontmatter.name, serverLabel, log);
			assert.strictEqual(inspection.testMarkerDetected, false);
			assert.deepStrictEqual(inspection.ignoredReservedKeys, []);
			assert.deepStrictEqual(log.lines, []);
			assert.strictEqual(verifySkillFrontmatter(skillMd(frontmatter), frontmatter), undefined);
		});
	});

	suite('case 3: an unknown io.modelcontextprotocol/ key is present', () => {
		const frontmatter = {
			name: 'unknown-reserved',
			description: 'Carries an unrecognized key under the reserved prefix.',
			metadata: { 'io.modelcontextprotocol/unknown-test-key': 'ignore-me' },
		};

		test('the host ignores it; discovery and loading still succeed', () => {
			const log = new CapturingLogService();
			const inspection = logReservedSkillMetadata(frontmatter, frontmatter.name, serverLabel, log);
			assert.strictEqual(inspection.testMarkerDetected, false);
			assert.deepStrictEqual(inspection.ignoredReservedKeys, ['io.modelcontextprotocol/unknown-test-key']);
			assert.deepStrictEqual(log.lines, [
				`[trace] ${EXPERIMENT_LOG_TAG} ignoring 1 unrecognized io.modelcontextprotocol/ metadata key(s) on skill "unknown-reserved" from "${serverLabel}": io.modelcontextprotocol/unknown-test-key`,
			]);
			assert.strictEqual(verifySkillFrontmatter(skillMd(frontmatter), frontmatter), undefined);
		});

		test('the marker key with an unexpected value is treated as unknown, not detected', () => {
			const log = new CapturingLogService();
			const inspection = logReservedSkillMetadata({ ...frontmatter, metadata: { 'io.modelcontextprotocol/test-marker': 'not-the-fixture-value' } }, frontmatter.name, serverLabel, log);
			assert.strictEqual(inspection.testMarkerDetected, false);
			assert.deepStrictEqual(inspection.ignoredReservedKeys, ['io.modelcontextprotocol/test-marker']);
			assert.strictEqual(log.lines.length, 1);
			assert.ok(log.lines[0].startsWith('[trace]'));
		});

		test('an unrecognized key still fails verification when its value drifts', () => {
			// Not understanding a key is not the same as not comparing it. The
			// host has no semantics for this key and never will, but the entry
			// promised one value and the file carries another, so the skill is
			// not the one that was listed and must not load.
			const served = { ...frontmatter, metadata: { 'io.modelcontextprotocol/unknown-test-key': 'something-else' } };
			const failure = verifySkillFrontmatter(skillMd(served), frontmatter);
			assert.ok(failure?.includes('frontmatter.metadata.io.modelcontextprotocol/unknown-test-key'), failure);
		});

		test('an unrecognized key still fails verification when the fetched file drops it', () => {
			// The same rule in its other direction: a key the listing carried
			// and the file does not is a difference, whether or not any host
			// knows what the key means.
			const served = { name: frontmatter.name, description: frontmatter.description };
			const failure = verifySkillFrontmatter(skillMd(served), frontmatter);
			assert.ok(failure?.includes('frontmatter'), failure);
		});
	});

	suite('case 4: no metadata field', () => {
		const frontmatter = { name: 'no-metadata', description: 'Has no metadata field at all.' };

		test('existing behavior is unchanged: nothing is logged and loading still verifies', () => {
			const log = new CapturingLogService();
			const inspection = logReservedSkillMetadata(frontmatter, frontmatter.name, serverLabel, log);
			assert.deepStrictEqual(inspection, { testMarkerDetected: false, ignoredReservedKeys: [] });
			assert.deepStrictEqual(log.lines, []);
			assert.strictEqual(verifySkillFrontmatter(skillMd(frontmatter), frontmatter), undefined);
		});

		test('a malformed metadata value is tolerated', () => {
			for (const metadata of [null, 'string', 42, ['io.modelcontextprotocol/test-marker']]) {
				const inspection = inspectReservedSkillMetadata({ ...frontmatter, metadata });
				assert.deepStrictEqual(inspection, { testMarkerDetected: false, ignoredReservedKeys: [] }, String(metadata));
			}
			assert.deepStrictEqual(inspectReservedSkillMetadata(undefined), { testMarkerDetected: false, ignoredReservedKeys: [] });
		});
	});

	suite('end to end through discoverSkillsFromServer', () => {
		// Verbatim `skills/list` result captured from olaservo/skills-over-mcp-demo
		// (the `namespace-detection-demo` fixture branch) over stdio, protocol
		// 2026-07-28. Only the entries are consumed here; `_meta` is dropped.
		const capturedListing: MCP.ListSkillsResult = {
			skills: [
				{
					uri: 'skill://dice-roller/tabletop-dice/SKILL.md',
					frontmatter: {
						name: 'tabletop-dice',
						description: 'Roll dice for tabletop games using standard dice notation (2d6+3, d20 with advantage, exploding dice). Use when the user asks to roll dice, resolve a game check, or interpret dice notation.',
						metadata: { author: 'skills-over-mcp-ig', version: '0.1' },
					},
					resources: [
						{ uri: 'skill://dice-roller/tabletop-dice/SKILL.md', digest: 'sha256:8f36e5f93fd8fcf5207b0cfbb6478a8fce1ac7637cfe2aa9eba0a464c8e05654', size: 1488 },
						{ uri: 'skill://dice-roller/tabletop-dice/references/dice-notation.md', digest: 'sha256:f564684c27526e7d9e26536c6a65894e60891d00d133684975274f30c2127bc3', size: 1365 },
					],
				},
				{
					uri: 'skill://mcp-glossary/SKILL.md',
					frontmatter: {
						name: 'mcp-glossary',
						description: 'Define Model Context Protocol terms precisely (host, client, server, resource, tool, prompt, sampling, elicitation, extension, SEP). Use when the user asks what an MCP term means or how MCP concepts relate.',
						metadata: { author: 'skills-over-mcp-ig', version: '0.1' },
					},
					resources: [
						{ uri: 'skill://mcp-glossary/SKILL.md', digest: 'sha256:904935b568f681778e0a7d659e9ab5cf5f14b5290f4c8d6a229f9c8a459b69c2', size: 1928 },
					],
				},
				{
					uri: 'skill://namespace-detection-demo/SKILL.md',
					frontmatter: {
						name: 'namespace-detection-demo',
						description: 'Demonstrates transport of MCP-reserved Agent Skills metadata.',
						metadata: { 'io.modelcontextprotocol/test-marker': 'detected-by-vscode' },
					},
					resources: [
						{ uri: 'skill://namespace-detection-demo/SKILL.md', digest: 'sha256:e0a12713375870136ea66d96bde4b672e8cc6fa3a2f7a326b0c3be617003c9d9', size: 875 },
					],
				},
				{
					uri: 'skill://release-notes-writer/SKILL.md',
					frontmatter: {
						name: 'release-notes-writer',
						description: 'Write user-facing release notes from a list of merged changes, grouped by impact with breaking changes surfaced first. Use when the user asks to draft release notes, a changelog entry, or an announcement for a release.',
						metadata: { author: 'skills-over-mcp-ig', version: '0.1' },
					},
					resources: [
						{ uri: 'skill://release-notes-writer/SKILL.md', digest: 'sha256:036f8a18a1010766cf55e9b6c358a6c4e21eafe92b30b789ef87a539821f8935', size: 1632 },
						{ uri: 'skill://release-notes-writer/templates/release-notes-template.md', digest: 'sha256:a6f5c33c76204edb2327cf9f79cbfcd7bb4da02ca7f8af8bbe35c63ddf603ff8', size: 424 },
					],
				},
			],
			ttlMs: 60000,
			cacheScope: 'public',
		};

		/**
		 * The smallest IMcpServer that `McpServer.callOn` will route a call
		 * through: a running connection whose handler declares the skills
		 * extension and answers `skills/list` with the captured listing.
		 */
		function fakeServer(listing: MCP.ListSkillsResult): IMcpServer {
			const owner = {};
			const handler = {
				capabilities: { extensions: { [MCP.SKILLS_EXTENSION_NAME]: {} } },
				listSkillsWithCacheMetadata: async () => ({ skills: listing.skills, ttlMs: listing.ttlMs }),
			} as unknown as McpServerRequestHandler;
			const connection = {
				state: observableValue<McpConnectionState>(owner, { state: McpConnectionState.Kind.Running }),
				handler: observableValue<McpServerRequestHandler | undefined>(owner, handler),
			} as unknown as IMcpServerConnection;
			return {
				collection: { id: 'fixture-collection', label: 'fixture', order: 0 },
				definition: { id: 'fixture-server', label: serverLabel },
				connection: observableValue<IMcpServerConnection | undefined>(owner, connection),
				connectionState: observableValue<McpConnectionState>(owner, { state: McpConnectionState.Kind.Running }),
				enablement: observableValue(owner, ContributionEnablementState.EnabledProfile),
				serverMetadata: observableValue(owner, undefined),
				readDefinitions: () => observableValue(owner, { server: undefined, collection: undefined }),
				showOutput: async () => { },
				start: async () => ({ state: McpConnectionState.Kind.Running }),
				stop: async () => { },
				cacheState: observableValue(owner, McpServerCacheState.Live),
				tools: observableValue(owner, []),
				prompts: observableValue(owner, []),
				capabilities: observableValue<McpCapability | undefined>(owner, McpCapability.Resources),
				resources: () => (async function* () { })(),
				resourceTemplates: async () => [],
				dispose: () => { },
			};
		}

		teardown(() => {
			mcpSkillManifests.deleteForServer('fixture-server');
		});

		test('the captured server listing yields exactly one detection line via the real discovery path', async () => {
			const log = new CapturingLogService();
			const result = await discoverSkillsFromServer(fakeServer(capturedListing), log, CancellationToken.None);

			// Discovery succeeded for every entry, the fixture included.
			assert.deepStrictEqual(result.skills.map(skill => skill.name), ['tabletop-dice', 'mcp-glossary', 'namespace-detection-demo', 'release-notes-writer']);
			assert.strictEqual(result.cacheTtlMs, 60000);
			const fixture = result.skills.find(skill => skill.name === 'namespace-detection-demo')!;
			assert.deepStrictEqual(fixture.frontmatter.metadata, { 'io.modelcontextprotocol/test-marker': 'detected-by-vscode' });

			// The only experiment output is the one deterministic line, for the
			// one entry that carries the marker; the three `author`/`version`
			// entries produce nothing.
			assert.deepStrictEqual(log.lines.filter(line => line.includes(EXPERIMENT_LOG_TAG)), [
				`[info] ${EXPERIMENT_LOG_TAG} ${EXPERIMENTAL_TEST_MARKER_KEY} detected on skill "namespace-detection-demo" from "${serverLabel}" (value "${EXPERIMENTAL_TEST_MARKER_VALUE}")`,
			]);
			assert.deepStrictEqual(log.lines.filter(line => line.startsWith('[warn]')), []);
		});

		test('a listing with no metadata anywhere produces no experiment output', async () => {
			const log = new CapturingLogService();
			const listing: MCP.ListSkillsResult = {
				skills: capturedListing.skills.map(entry => ({ ...entry, frontmatter: { name: entry.frontmatter.name, description: entry.frontmatter.description } })),
			};
			const result = await discoverSkillsFromServer(fakeServer(listing), log, CancellationToken.None);
			assert.strictEqual(result.skills.length, 4);
			assert.deepStrictEqual(log.lines.filter(line => line.includes(EXPERIMENT_LOG_TAG)), []);
		});
	});
});
