/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ILogService } from '../../../../platform/log/common/log.js';

/**
 * EXPERIMENTAL — NON-PRODUCTION PROOF OF CONCEPT.
 *
 * Working evidence for experimental-ext-skills#126, item 4: reserving the
 * `io.modelcontextprotocol/` prefix inside the Agent Skills `SKILL.md`
 * frontmatter `metadata` map. SEP-2640 already reserves the prefix on the MCP
 * side and defines no keys under it; this module checks whether a key under
 * that prefix, carried verbatim in a `skills/list` entry, reaches the host
 * intact and can be recognized there.
 *
 * What it does:
 *   - looks at `frontmatter.metadata` of a discovered skill entry;
 *   - when `io.modelcontextprotocol/test-marker` is present with the value
 *     `detected-by-vscode`, emits one deterministic info log line;
 *   - any other key under the prefix is ignored (a trace line records that);
 *   - keys in other namespaces (`com.example/…`) and entries without
 *     `metadata` are not this detector's concern and produce nothing.
 *
 * What it must not do: affect discovery, loading, verification, or anything
 * the model sees. The return value is only consumed by tests.
 *
 * `io.modelcontextprotocol/test-marker` is a test fixture, not a proposed
 * property. This is frontmatter `metadata`, not MCP `_meta`; the
 * `io.modelcontextprotocol.skills/` `_meta` convention is unrelated.
 */

export const MCP_SKILL_METADATA_PREFIX = 'io.modelcontextprotocol/';
export const EXPERIMENTAL_TEST_MARKER_KEY = 'io.modelcontextprotocol/test-marker';
export const EXPERIMENTAL_TEST_MARKER_VALUE = 'detected-by-vscode';
export const EXPERIMENT_LOG_TAG = '[mcp-skills-experiment]';

export interface IReservedSkillMetadataInspection {
	/** `io.modelcontextprotocol/test-marker` was present with the expected value. */
	readonly testMarkerDetected: boolean;
	/** Keys under the reserved prefix that were seen and ignored. */
	readonly ignoredReservedKeys: readonly string[];
}

const NOTHING: IReservedSkillMetadataInspection = { testMarkerDetected: false, ignoredReservedKeys: [] };

/**
 * Pure inspection of an entry's frontmatter. Tolerates a missing or malformed
 * `metadata` value by reporting nothing.
 */
export function inspectReservedSkillMetadata(frontmatter: Readonly<Record<string, unknown>> | undefined): IReservedSkillMetadataInspection {
	const metadata = frontmatter?.metadata;
	if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
		return NOTHING;
	}

	let testMarkerDetected = false;
	const ignoredReservedKeys: string[] = [];
	for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) {
		if (!key.startsWith(MCP_SKILL_METADATA_PREFIX)) {
			continue; // vendor namespaces are out of scope for this detector
		}
		if (key === EXPERIMENTAL_TEST_MARKER_KEY && value === EXPERIMENTAL_TEST_MARKER_VALUE) {
			testMarkerDetected = true;
		} else {
			ignoredReservedKeys.push(key);
		}
	}
	return { testMarkerDetected, ignoredReservedKeys };
}

/**
 * Inspects and logs. Called once per entry during discovery; has no effect on
 * the discovered skill.
 */
export function logReservedSkillMetadata(
	frontmatter: Readonly<Record<string, unknown>> | undefined,
	skillName: string,
	serverLabel: string,
	logService: ILogService,
): IReservedSkillMetadataInspection {
	const inspection = inspectReservedSkillMetadata(frontmatter);
	if (inspection.testMarkerDetected) {
		logService.info(`${EXPERIMENT_LOG_TAG} ${EXPERIMENTAL_TEST_MARKER_KEY} detected on skill "${skillName}" from "${serverLabel}" (value "${EXPERIMENTAL_TEST_MARKER_VALUE}")`);
	}
	if (inspection.ignoredReservedKeys.length) {
		logService.trace(`${EXPERIMENT_LOG_TAG} ignoring ${inspection.ignoredReservedKeys.length} unrecognized ${MCP_SKILL_METADATA_PREFIX} metadata key(s) on skill "${skillName}" from "${serverLabel}": ${inspection.ignoredReservedKeys.join(', ')}`);
	}
	return inspection;
}
