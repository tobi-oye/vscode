/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { MCP_SKILL_INDEX_URI, skillNameFromUri } from '../../common/mcpSkillDiscovery.js';
import { McpResourceURI } from '../../common/mcpTypes.js';

suite('MCP Skill Discovery', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	suite('skillNameFromUri', () => {
		test('extracts the name from a flat skill path', () => {
			assert.strictEqual(skillNameFromUri('skill://git-workflow/SKILL.md'), 'git-workflow');
		});

		test('takes the final segment of a nested skill path', () => {
			// Per the convention the prefix is the server's organizational
			// choice; only the last segment is the skill name.
			assert.strictEqual(skillNameFromUri('skill://acme/billing/refunds/SKILL.md'), 'refunds');
		});

		test('rejects supporting files within a skill', () => {
			// Only the SKILL.md entry point identifies a skill; siblings are
			// ordinary resources reached by relative reference.
			assert.strictEqual(skillNameFromUri('skill://pdf-processing/references/FORMS.md'), undefined);
			assert.strictEqual(skillNameFromUri('skill://acme/billing/refunds/templates/email.md'), undefined);
		});

		test('rejects non-skill schemes', () => {
			assert.strictEqual(skillNameFromUri('file:///tmp/git-workflow/SKILL.md'), undefined);
			assert.strictEqual(skillNameFromUri('https://example.com/skills/x/SKILL.md'), undefined);
		});

		test('does not treat the well-known index as a skill', () => {
			// `index.json` cannot collide with a skill name, and the index is
			// an enumeration resource rather than a skill entry point.
			assert.strictEqual(skillNameFromUri(MCP_SKILL_INDEX_URI), undefined);
		});

		test('rejects a bare SKILL.md with no skill path', () => {
			assert.strictEqual(skillNameFromUri('skill:///SKILL.md'), undefined);
		});
	});

	suite('index entry shapes', () => {
		// Verbatim excerpt of what https://huggingface.co/mcp actually serves
		// at skill://index.json — the first real SEP-2640 server. Note there
		// is no `type` discriminator, name/description are nested under
		// `frontmatter`, and `digest` is present, all of which differ from
		// the earlier draft shape.
		const liveHuggingFaceEntry = {
			url: 'skill://hf-cli/SKILL.md',
			digest: 'sha256:a6b3fcf3bd0a6164aeda357f483295638cbaee54f56f0cec13462e647920ec37',
			frontmatter: { name: 'hf-cli', description: 'Hugging Face Hub CLI.' },
		};
		const earlierDraftEntry = {
			name: 'git-workflow',
			type: 'skill-md',
			description: 'Follow team Git conventions.',
			url: 'skill://git-workflow/SKILL.md',
		};

		test('the live shape yields a usable name and description', () => {
			assert.strictEqual(skillNameFromUri(liveHuggingFaceEntry.url), 'hf-cli');
			const description = liveHuggingFaceEntry.frontmatter?.description ?? undefined;
			assert.strictEqual(description, 'Hugging Face Hub CLI.');
		});

		test('the earlier draft shape still resolves', () => {
			assert.strictEqual(skillNameFromUri(earlierDraftEntry.url), 'git-workflow');
			const entry = earlierDraftEntry as { frontmatter?: { description?: string }; description?: string };
			assert.strictEqual(entry.frontmatter?.description ?? entry.description, 'Follow team Git conventions.');
		});

		test('archive-only entries are not skill entry points', () => {
			// Archive URIs appear in the live listing alongside SKILL.md ones
			// and must not be mistaken for skills.
			assert.strictEqual(skillNameFromUri('skill://hf-cloud-python-env-setup.tar.gz'), undefined);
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
	});
});
