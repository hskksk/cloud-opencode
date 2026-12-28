import { describe, expect, it } from 'vitest';
import {
  createGithubProxyScope,
  verifyGithubProxyScope,
  isAllowedGithubGraphqlRequest,
  githubPrCreateRepositoryId,
} from '../src/github-graphql-proxy.js';
import {
  ISSUE_LIST_QUERY,
  PR_LIST_QUERY,
  PR_VIEW_QUERY,
  REPOSITORY_INFO_QUERY,
  PR_FOR_BRANCH_QUERY,
  PR_CREATE_MUTATION,
} from './github-graphql-fixtures.js';

const secret = 'test-secret';
const repos = ['example/repo'];

describe('GitHub GraphQL broker authorization', () => {
  it('binds scope to the originating sandbox and detects tampering', () => {
    const token = createGithubProxyScope(secret, {
      sandboxName: 'sandbox-one',
      repositories: repos,
    });
    expect(verifyGithubProxyScope(secret, token, 'sandbox-one')).toEqual({
      repositories: repos,
      allowPrCreate: false,
    });
    expect(verifyGithubProxyScope(secret, token, 'sandbox-two')).toBeNull();
    expect(verifyGithubProxyScope('wrong', token, 'sandbox-one')).toBeNull();
    expect(verifyGithubProxyScope(secret, `${token}.extra`, 'sandbox-one')).toBeNull();
  });

  it('allows known gh read documents only for permitted repositories', () => {
    for (const query of [ISSUE_LIST_QUERY, PR_LIST_QUERY, PR_VIEW_QUERY]) {
      expect(
        isAllowedGithubGraphqlRequest(
          { query, variables: { owner: 'EXAMPLE', repo: 'Repo' } },
          repos,
        ),
      ).toBe(true);
      expect(
        isAllowedGithubGraphqlRequest(
          { query, variables: { owner: 'example', repo: 'other' } },
          repos,
        ),
      ).toBe(false);
      expect(
        isAllowedGithubGraphqlRequest(
          {
            query:
              query + ' mutation{deleteRepository(input:{repositoryId:"x"}){clientMutationId}}',
            variables: { owner: 'example', repo: 'repo' },
          },
          repos,
        ),
      ).toBe(false);
    }
    expect(
      isAllowedGithubGraphqlRequest(
        { query: 'query { viewer { login } }', variables: { owner: 'example', repo: 'repo' } },
        repos,
      ),
    ).toBe(false);
    expect(
      isAllowedGithubGraphqlRequest(
        { query: REPOSITORY_INFO_QUERY, variables: { owner: 'example', name: 'repo' } },
        repos,
      ),
    ).toBe(true);
    expect(
      isAllowedGithubGraphqlRequest(
        { query: PR_FOR_BRANCH_QUERY, variables: { owner: 'example', repo: 'repo' } },
        repos,
      ),
    ).toBe(true);
  });

  it('accepts only the fixed PR creation mutation for same-repository heads', () => {
    const input = {
      repositoryId: 'R_repo',
      baseRefName: 'main',
      headRefName: 'feature',
      title: 'title',
      body: 'body',
      draft: false,
      maintainerCanModify: true,
    };
    expect(githubPrCreateRepositoryId({ query: PR_CREATE_MUTATION, variables: { input } })).toBe(
      'R_repo',
    );
    expect(
      githubPrCreateRepositoryId({
        query: PR_CREATE_MUTATION,
        variables: { input: { ...input, headRefName: 'other:feature' } },
      }),
    ).toBeNull();
    expect(
      githubPrCreateRepositoryId({
        query: PR_CREATE_MUTATION,
        variables: { input: { ...input, headRepositoryId: 'R_other' } },
      }),
    ).toBeNull();
  });
});
