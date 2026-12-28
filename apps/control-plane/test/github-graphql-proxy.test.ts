import { describe, expect, it, vi } from 'vitest';
import { createGithubProxyScope } from '@cloud-opencode/runtime-provider';
import {
  createGithubGraphqlProxy,
  forwardGithubGraphql,
  matchesGithubProxySandbox,
} from '../src/services/github-graphql-proxy.js';
import { ISSUE_LIST_QUERY, PR_CREATE_MUTATION } from './github-graphql-fixtures.js';

const token = 'test-github-token';
const scope = createGithubProxyScope(token, {
  sandboxName: 'sandbox-one',
  repositories: ['example/repo'],
});
const request = (body: unknown) =>
  new Request('https://api.github.com/graphql', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });

describe('GitHub GraphQL proxy', () => {
  it('accepts the verified sandbox name or a matching current session ID', async () => {
    const lookup = vi.fn(async () => 'sbx-current');
    expect(
      await matchesGithubProxySandbox(
        { sandboxName: 'sandbox-one', sandboxId: 'sbx-current' },
        'sandbox-one',
        lookup,
      ),
    ).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
    expect(
      await matchesGithubProxySandbox(
        { sandboxName: 'sbx-current', sandboxId: 'sbx-current' },
        'sandbox-one',
        lookup,
      ),
    ).toBe(true);
    expect(
      await matchesGithubProxySandbox(
        { sandboxName: 'sbx-stale', sandboxId: 'sbx-stale' },
        'sandbox-one',
        lookup,
      ),
    ).toBe(false);
    expect(
      await matchesGithubProxySandbox(
        { sandboxName: 'other', sandboxId: 'sbx-current' },
        'sandbox-one',
        lookup,
      ),
    ).toBe(false);
  });
  it('rejects direct requests without Vercel sandbox identity', async () => {
    const response = await createGithubGraphqlProxy(
      scope,
      token,
    )(
      new Request(`https://cp.example/internal/v1/github-graphql/${scope}/graphql`, {
        method: 'POST',
        body: JSON.stringify({
          query: ISSUE_LIST_QUERY,
          variables: { owner: 'example', repo: 'repo' },
        }),
      }),
    );
    expect(response.status).toBe(403);
  });
  it('forwards only approved requests with the injected token', async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
    const response = await forwardGithubGraphql(
      request({
        query: ISSUE_LIST_QUERY,
        variables: { owner: 'example', repo: 'repo' },
        extensions: { ignored: true },
      }),
      'sandbox-one',
      scope,
      token,
      upstream,
    );
    expect(response.status).toBe(200);
    const [url, options] = upstream.mock.calls[0]!;
    expect(url).toBe('https://api.github.com/graphql');
    expect(new Headers(options?.headers).get('authorization')).toBe(`Bearer ${token}`);
    expect(options?.redirect).toBe('manual');
    expect(JSON.parse(String(options?.body))).not.toHaveProperty('extensions');
  });

  it('does not call GitHub for a different repository or sandbox', async () => {
    const upstream = vi.fn();
    const deniedRepo = await forwardGithubGraphql(
      request({ query: ISSUE_LIST_QUERY, variables: { owner: 'other', repo: 'repo' } }),
      'sandbox-one',
      scope,
      token,
      upstream as typeof fetch,
    );
    const deniedSandbox = await forwardGithubGraphql(
      request({ query: ISSUE_LIST_QUERY, variables: { owner: 'example', repo: 'repo' } }),
      'sandbox-two',
      scope,
      token,
      upstream as typeof fetch,
    );
    expect([deniedRepo.status, deniedSandbox.status]).toEqual([403, 403]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('authorizes PR creation by resolving its repository ID before writing', async () => {
    const writableScope = createGithubProxyScope(token, {
      sandboxName: 'sandbox-one',
      repositories: ['example/repo'],
      allowPrCreate: true,
    });
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { node: { __typename: 'Repository', name: 'repo', owner: { login: 'example' } } },
        }),
        { status: 200 },
      ),
    );
    const payload = {
      query: PR_CREATE_MUTATION,
      variables: {
        input: {
          repositoryId: 'R_allowed',
          baseRefName: 'main',
          headRefName: 'feature',
          title: 'title',
        },
      },
    };
    expect(
      (await forwardGithubGraphql(request(payload), 'sandbox-one', writableScope, token, upstream))
        .status,
    ).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body)).variables).toEqual({
      id: 'R_allowed',
    });
    expect(JSON.parse(String(upstream.mock.calls[1]?.[1]?.body)).query).toBe(PR_CREATE_MUTATION);
  });

  it('does not forward writes for a different repository or a read-only scope', async () => {
    const writableScope = createGithubProxyScope(token, {
      sandboxName: 'sandbox-one',
      repositories: ['example/repo'],
      allowPrCreate: true,
    });
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            node: { __typename: 'Repository', name: 'private', owner: { login: 'other' } },
          },
        }),
        { status: 200 },
      ),
    );
    const payload = {
      query: PR_CREATE_MUTATION,
      variables: {
        input: {
          repositoryId: 'R_other',
          baseRefName: 'main',
          headRefName: 'feature',
          title: 'title',
        },
      },
    };
    expect(
      (await forwardGithubGraphql(request(payload), 'sandbox-one', scope, token, upstream)).status,
    ).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    expect(
      (await forwardGithubGraphql(request(payload), 'sandbox-one', writableScope, token, upstream))
        .status,
    ).toBe(403);
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
