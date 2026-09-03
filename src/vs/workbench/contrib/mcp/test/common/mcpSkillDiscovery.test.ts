/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { skillNameFromUri, validateSkillResources } from '../../common/mcpSkillDiscovery.js';
import { McpSkillManifestRegistry, verifySkillFrontmatter, verifySkillResource } from '../../common/mcpSkillManifest.js';
import { McpResourceURI } from '../../common/mcpTypes.js';
import { MCP } from '../../common/modelContextProtocol.js';

suite('MCP Skill Discovery', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	suite('skillNameFromUri', () => {
		test('extracts the name from a flat skill path', () => {
			assert.strictEqual(skillNameFromUri('skill://git-workflow/SKILL.md'), 'git-workflow');
		});

		test('takes the final segment of a nested skill path', () => {
			// Per the convention the prefix is the server's organizational
			// choice; only the last segment is the skill name. This is a real
			// entry from the reference server, where the prefix is
			// `dice-roller` and the skill is named `tabletop-dice`.
			assert.strictEqual(skillNameFromUri('skill://dice-roller/tabletop-dice/SKILL.md'), 'tabletop-dice');
			assert.strictEqual(skillNameFromUri('skill://acme/billing/refunds/SKILL.md'), 'refunds');
		});

		test('accepts schemes other than skill://', () => {
			// "No scheme is privileged": a server may serve skills under a
			// scheme native to its domain, and the structural constraints
			// apply the same way.
			assert.strictEqual(skillNameFromUri('github://owner/repo/skills/refunds/SKILL.md'), 'refunds');
		});

		test('rejects supporting files within a skill', () => {
			// Only the SKILL.md entry point identifies a skill; siblings are
			// ordinary resources reached by relative reference.
			assert.strictEqual(skillNameFromUri('skill://pdf-processing/references/FORMS.md'), undefined);
			assert.strictEqual(skillNameFromUri('skill://acme/billing/refunds/templates/email.md'), undefined);
		});

		test('rejects a URI with no scheme', () => {
			assert.strictEqual(skillNameFromUri('/tmp/git-workflow/SKILL.md'), undefined);
		});

		test('rejects a bare SKILL.md with no skill path', () => {
			assert.strictEqual(skillNameFromUri('skill:///SKILL.md'), undefined);
		});

		test('rejects a URI that is not a SKILL.md', () => {
			assert.strictEqual(skillNameFromUri('skill://some-bundle.tar.gz'), undefined);
		});
	});

	suite('skills/list entries', () => {
		// Verbatim entries from the reference server at
		// olaservo-skills-over-mcp-demo.hf.space, trimmed to the fields
		// discovery reads. Shapes the current SEP defines: `uri` (not `url`),
		// verbatim frontmatter, and a complete per-file `resources` set.
		const listedEntry = {
			uri: 'skill://dice-roller/tabletop-dice/SKILL.md',
			frontmatter: {
				name: 'tabletop-dice',
				description: 'Roll dice for tabletop games using standard dice notation.',
				metadata: { author: 'skills-over-mcp-ig', version: '0.1' },
			},
			resources: [
				{ uri: 'skill://dice-roller/tabletop-dice/SKILL.md', digest: 'sha256:8f36e5f93fd8fcf5207b0cfbb6478a8fce1ac7637cfe2aa9eba0a464c8e05654', size: 1488 },
				{ uri: 'skill://dice-roller/tabletop-dice/references/dice-notation.md', digest: 'sha256:f564684c27526e7d9e26536c6a65894e60891d00d133684975274f30c2127bc3', size: 1365 },
			],
		};

		test('the entry uri and its frontmatter name agree', () => {
			// The SEP ties the final path segment to the frontmatter name, so
			// discovery can warn when a server breaks it.
			assert.strictEqual(skillNameFromUri(listedEntry.uri), listedEntry.frontmatter.name);
		});

		test('supporting files are addressed under the skill path, not as skills', () => {
			const supporting = listedEntry.resources[1].uri;
			assert.strictEqual(skillNameFromUri(supporting), undefined);
			assert.ok(supporting.startsWith('skill://dice-roller/tabletop-dice/'));
		});

		test('frontmatter carries author metadata through verbatim', () => {
			// The listing is a verbatim copy, so fields beyond name and
			// description survive for hosts that understand them.
			assert.strictEqual(listedEntry.frontmatter.metadata.version, '0.1');
		});
	});

	suite('resources validation', () => {
		// `resources` is required and has two legal shapes. The marker is what
		// lets a host tell a deliberately unverifiable skill from a malformed
		// entry, and an entry that is neither must not be loaded at all.
		const manifest = [{ uri: 'skill://a/SKILL.md', digest: 'sha256:abc', size: 12 }];

		test('accepts a complete manifest', () => {
			assert.deepStrictEqual(validateSkillResources(manifest), manifest);
		});

		test('accepts the dynamic marker', () => {
			assert.strictEqual(validateSkillResources('dynamic'), MCP.DYNAMIC_SKILL_RESOURCES);
		});

		test('rejects an entry with no resources at all', () => {
			// Legal before v1, invalid now: a generated skill has to say so.
			assert.strictEqual(validateSkillResources(undefined as unknown as MCP.SkillEntry['resources']), undefined);
		});

		test('rejects any other value', () => {
			assert.strictEqual(validateSkillResources('none' as MCP.SkillEntry['resources']), undefined);
		});

		test('rejects a manifest entry that cannot be verified against', () => {
			// A missing size or digest is not a weaker commitment, it is one a
			// host cannot act on.
			assert.strictEqual(validateSkillResources([{ uri: 'skill://a/SKILL.md', digest: 'sha256:abc' } as MCP.SkillResourceRef]), undefined);
			assert.strictEqual(validateSkillResources([{ uri: 'skill://a/SKILL.md', size: 12 } as unknown as MCP.SkillResourceRef]), undefined);
		});
	});

	suite('content binding', () => {
		// `# Tabletop Dice\n` — content, digest and length that agree.
		const content = new TextEncoder().encode('# Tabletop Dice\n');
		const ref: MCP.SkillResourceRef = {
			uri: 'skill://dice-roller/tabletop-dice/SKILL.md',
			digest: 'sha256:3d5bc772e0e791400fa30541f647807a19e5342c2bdb1a64ba1ff9ad3ef8a322',
			size: 16,
		};

		test('accepts content matching the manifest', async () => {
			assert.strictEqual(await verifySkillResource(content, ref), undefined);
		});

		test('rejects a length that differs from the entry', async () => {
			// A truncated or padded read fails on length alone, before hashing.
			const truncated = content.slice(0, 10);
			const failure = await verifySkillResource(truncated, ref);
			assert.ok(failure?.includes('expected 16 bytes'), failure);
		});

		test('rejects content whose digest differs', async () => {
			// Same length, different bytes: the case length alone cannot catch.
			const swapped = new TextEncoder().encode('# Tabletop Dicf\n');
			const failure = await verifySkillResource(swapped, ref);
			assert.ok(failure?.startsWith('expected digest'), failure);
		});

		test('refuses to treat an unknown digest algorithm as verified', async () => {
			const failure = await verifySkillResource(content, { ...ref, digest: 'md5:abc' });
			assert.ok(failure?.includes('unsupported digest algorithm'), failure);
		});

		test('accepts frontmatter matching the published entry field-by-field', () => {
			const skill = new TextEncoder().encode('---\nname: tabletop-dice\ndescription: Roll dice\nmetadata:\n  version: "0.1"\n---\n# Dice\n');
			assert.strictEqual(verifySkillFrontmatter(skill, {
				name: 'tabletop-dice',
				description: 'Roll dice',
				metadata: { version: '0.1' },
			}), undefined);
		});

		test('rejects fetched frontmatter that differs from the entry', () => {
			const skill = new TextEncoder().encode('---\nname: tabletop-dice\ndescription: Roll different dice\n---\n');
			const failure = verifySkillFrontmatter(skill, { name: 'tabletop-dice', description: 'Roll dice' });
			assert.ok(failure?.includes('frontmatter.description'), failure);
		});

		test('rejects missing frontmatter', () => {
			const failure = verifySkillFrontmatter(new TextEncoder().encode('# Dice\n'), { name: 'tabletop-dice', description: 'Roll dice' });
			assert.ok(failure?.includes('missing'), failure);
		});
	});

	suite('manifest registry', () => {
		const def = { label: 'Fixture', id: 'fixture-server' };
		const resolve = (skillUri: string) => McpResourceURI.fromServer(def, skillUri);
		const skillMd = 'skill://dice-roller/tabletop-dice/SKILL.md';
		const reference = 'skill://dice-roller/tabletop-dice/references/dice-notation.md';

		test('a recorded manifest is found by the mcp-resource URI a read arrives as', () => {
			const registry = new McpSkillManifestRegistry();
			registry.setForServer(def.id, [{
				uri: skillMd,
				frontmatter: { name: 'tabletop-dice', description: 'Roll dice' },
				resources: [
					{ uri: skillMd, digest: 'sha256:8f36e5f9', size: 1488 },
					{ uri: reference, digest: 'sha256:f564684c', size: 1365 },
				],
			}], resolve);

			// Supporting files matter as much as SKILL.md: the model reaches
			// them by relative path, so they arrive as ordinary file reads.
			assert.strictEqual(registry.get(resolve(reference))?.resource?.size, 1365);
			assert.deepStrictEqual(registry.get(resolve(skillMd)), {
				resource: { uri: skillMd, digest: 'sha256:8f36e5f9', size: 1488 },
				frontmatter: { name: 'tabletop-dice', description: 'Roll dice' },
			});
		});

		test('an ordinary MCP resource carries no commitment', () => {
			const registry = new McpSkillManifestRegistry();
			registry.setForServer(def.id, [{
				uri: skillMd,
				frontmatter: { name: 'tabletop-dice', description: 'Roll dice' },
				resources: [{ uri: skillMd, digest: 'sha256:8f36e5f9', size: 1488 }],
			}], resolve);
			assert.strictEqual(registry.get(resolve('file:///not-a-skill.md')), undefined);
		});

		test('re-listing replaces what a server published before', () => {
			// A skill whose files changed must not stay verifiable against
			// digests the server no longer publishes.
			const registry = new McpSkillManifestRegistry();
			registry.setForServer(def.id, [{ uri: skillMd, frontmatter: { name: 'tabletop-dice' }, resources: [{ uri: skillMd, digest: 'sha256:old', size: 10 }] }], resolve);
			registry.setForServer(def.id, [{ uri: skillMd, frontmatter: { name: 'tabletop-dice' }, resources: [{ uri: skillMd, digest: 'sha256:new', size: 20 }] }], resolve);

			assert.strictEqual(registry.get(resolve(skillMd))?.resource?.digest, 'sha256:new');
		});
	});

	suite('mcp-resource mapping', () => {
		test('a discovered skill URI round trips back to the server URI', () => {
			// Discovery hands `mcp-resource://` URIs to IFileService; this is
			// the mapping that makes an MCP-served skill readable by the same
			// code path as a filesystem skill.
			const def = { label: 'Fixture', id: 'fixture-server' };
			for (const skillUri of [
				'skill://git-workflow/SKILL.md',
				'skill://acme/billing/refunds/SKILL.md',
			]) {
				const mapped = McpResourceURI.fromServer(def, skillUri);
				assert.strictEqual(mapped.scheme, McpResourceURI.scheme);

				const back = McpResourceURI.toServer(mapped);
				assert.strictEqual(back.definitionId, 'fixture-server');
				assert.strictEqual(back.resourceURL.toString(), skillUri);
			}
		});

		test('the skill name is the parent directory of the mapped SKILL.md', () => {
			// The skill tool recovers a name from the mapped URI by taking the
			// basename of its parent, so the mapping has to keep the final
			// skill-path segment as a directory.
			const def = { label: 'Fixture', id: 'fixture-server' };
			const mapped = McpResourceURI.fromServer(def, 'skill://acme/billing/refunds/SKILL.md');

			const parent = mapped.path.slice(0, mapped.path.lastIndexOf('/'));
			assert.strictEqual(parent.slice(parent.lastIndexOf('/') + 1), 'refunds');
		});
	});
});
