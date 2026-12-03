import { describe, expect, it } from 'vitest';
import {
  approvalDisplayArgs,
  calledToolNames,
  MAX_ACTIVE_TOOLSETS,
  mergeToolsets,
  redactArgsForAudit,
} from './ai.service.tool-helpers.js';
import { AI_TOOLS, getOpenAITools } from './ai.tools.js';

describe('redactArgsForAudit', () => {
  it('keeps written file and Compose bodies out of audit rows, but not out of the approval prompt', () => {
    const fileWrite = {
      operation: 'write',
      nodeId: 'node-1',
      path: '/opt/app/.env',
      content: 'DB_PASSWORD=S3cr3t\nSTRIPE_SECRET_KEY=sk_live_abc\n',
    };
    expect(redactArgsForAudit('manage_node_file', fileWrite)).toEqual({
      operation: 'write',
      nodeId: 'node-1',
      path: '/opt/app/.env',
      content: { redacted: true, bytes: 49 },
    });
    expect(approvalDisplayArgs('manage_node_file', fileWrite).content).toBe(fileWrite.content);

    const compose = redactArgsForAudit('manage_docker_compose', {
      operation: 'revision_create',
      yaml: 'services:\n  app:\n    environment:\n      TOKEN: abc\n',
      files: [{ path: 'a.env', content: 'TOKEN=abc' }],
    });
    expect(JSON.stringify(compose)).not.toContain('abc');
  });

  it('bounds the arguments a large call stores', () => {
    const audited = redactArgsForAudit('gitlab_commit_files', {
      projectId: 'group/project',
      actions: Array.from({ length: 2000 }, (_, index) => ({ action: 'update', filePath: `src/file-${index}.ts` })),
    });
    expect(audited).toMatchObject({ projectId: 'group/project', argumentsTruncated: true });
    expect(JSON.stringify(audited).length).toBeLessThan(16 * 1024);
  });
});

describe('the tool working set', () => {
  it('adds categories to the open ones and closes the oldest past the limit', () => {
    expect(mergeToolsets(['Docker'], ['Managed Databases'])).toEqual(['Managed Databases', 'Docker']);
    expect(mergeToolsets(['Docker', 'Logging'], ['Docker'])).toEqual(['Docker', 'Logging']);
    expect(mergeToolsets(['A', 'B', 'C'], ['D', 'E'])).toEqual(['D', 'E', 'A', 'B']);
    expect(mergeToolsets(['A', 'B', 'C'], ['D', 'E'])).toHaveLength(MAX_ACTIVE_TOOLSETS);
    expect(mergeToolsets(['Docker'], [])).toEqual(['Docker']);
  });

  it('collects the tools the model called from stored and provider messages', () => {
    expect(
      calledToolNames([
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          tool_calls: [
            { id: '1', type: 'function', function: { name: 'manage_docker_container', arguments: '{}' } },
            { id: '2', type: 'function', function: { name: 'manage_container_link', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: '1', content: '{}' },
        { role: 'assistant', tool_calls: [{ function: { name: 'manage_docker_container' } }, { function: {} }] },
        null,
      ])
    ).toEqual(['manage_docker_container', 'manage_container_link']);
  });

  it('keeps a tool the model already called declared after its category closes', () => {
    // The DFK failure: Docker was open, the model opened Managed Databases, then called a Docker tool it had used
    // before, and the provider refused the whole response for an undeclared tool.
    const scopes = [...new Set(AI_TOOLS.flatMap((tool) => [tool.requiredScope, ...(tool.requiredScopes ?? [])]))];
    const docker = AI_TOOLS.find((tool) => tool.name === 'manage_container_link')!.category;
    const databases = AI_TOOLS.find((tool) => tool.name === 'manage_managed_database')!.category;
    expect(docker).not.toBe(databases);
    const names = (calledToolNames?: string[]) =>
      getOpenAITools([], scopes, false, { discoveredToolsets: [databases], calledToolNames }).map(
        (tool) => tool.function.name
      );

    expect(names()).toContain('manage_managed_database');
    expect(names()).not.toContain('manage_container_link');
    const withHistory = names(['manage_container_link']);
    expect(withHistory).toContain('manage_container_link');
    expect(withHistory).not.toContain('list_docker_containers');
  });
});
