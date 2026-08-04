/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { skillNameFromUri } from '../../common/mcpSkillDiscovery.js';
import { McpResourceURI } from '../../common/mcpTypes.js';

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
				{ uri: 'skill://dice-roller/tabletop-dice/SKILL.md', digest: 'sha256:8f36e5f93fd8fcf5207b0cfbb6478a8fce1ac7637cfe2aa9eba0a464c8e05654' },
				{ uri: 'skill://dice-roller/tabletop-dice/references/dice-notation.md', digest: 'sha256:f564684c27526e7d9e26536c6a65894e60891d00d133684975274f30c2127bc3' },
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
