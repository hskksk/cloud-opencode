import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Exact documents emitted by GitHub CLI 2.45/2.46. Unknown documents fail closed.
const READ_QUERY_HASHES = new Set([
  '4039c186bcdd5c59d9c6ee8a3457e8a5dbe60013e397aab41c4cf9666ceefbe7', // gh issue list
  '24162b0a7510c49b4b2c1d7bf1d8be660d497348dd015d483855685787c28f83', // gh pr list
  'bd7351871f1531f371972630eb8b3ce9e6b99e37629f2a1596bf10a34e09504a', // gh pr view NUMBER
  'adc9d0ec385ce2fc0eb20094b15e0895869025e94be048c17233103257eddea3', // gh pr create: existing PR
]);
const REPOSITORY_INFO_HASH = 'a5936216b822a72440aa541f2bf79885b7a8808cc37fbbd191e1567962ffebef';
const CREATE_PR_HASH = '5f2b97a70bee012f3245871462c8ae7cd840a70e549788d7d10c7e2321108e86';

interface GithubProxyScope {
  sandboxName: string;
  repositories: string[];
  allowPrCreate?: boolean;
}

function signature(secret: string, payload: string): Buffer {
  return createHmac('sha256', secret)
    .update('cloud-opencode-gh-proxy-v1\0')
    .update(payload)
    .digest();
}

export function createGithubProxyScope(secret: string, scope: GithubProxyScope): string {
  const payload = Buffer.from(JSON.stringify(scope)).toString('base64url');
  return `${payload}.${signature(secret, payload).toString('base64url')}`;
}

export function readGithubProxyScope(
  secret: string,
  scopeToken: string,
): { sandboxName: string; repositories: string[]; allowPrCreate: boolean } | null {
  const [payload, encodedSignature, extra] = scopeToken.split('.');
  if (!payload || !encodedSignature || extra !== undefined) return null;
  try {
    const provided = Buffer.from(encodedSignature, 'base64url');
    const expected = signature(secret, payload);
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
    const scope: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (
      typeof scope !== 'object' ||
      scope === null ||
      !('sandboxName' in scope) ||
      typeof scope.sandboxName !== 'string' ||
      scope.sandboxName.length === 0 ||
      !('repositories' in scope) ||
      !Array.isArray(scope.repositories) ||
      ('allowPrCreate' in scope && typeof scope.allowPrCreate !== 'boolean')
    )
      return null;
    if (
      !scope.repositories.every(
        (repo: unknown) => typeof repo === 'string' && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo),
      )
    )
      return null;
    return {
      sandboxName: scope.sandboxName,
      repositories: scope.repositories as string[],
      allowPrCreate: 'allowPrCreate' in scope && scope.allowPrCreate === true,
    };
  } catch {
    return null;
  }
}

export function verifyGithubProxyScope(
  secret: string,
  scopeToken: string,
  sandboxName: string,
): { repositories: string[]; allowPrCreate: boolean } | null {
  const scope = readGithubProxyScope(secret, scopeToken);
  if (!scope || scope.sandboxName !== sandboxName) return null;
  return { repositories: scope.repositories, allowPrCreate: scope.allowPrCreate };
}

/** Return the repository node ID only for the exact, supported gh PR-create mutation. */
export function githubPrCreateRepositoryId(body: unknown): string | null {
  if (
    typeof body !== 'object' ||
    body === null ||
    !('query' in body) ||
    typeof body.query !== 'string' ||
    createHash('sha256').update(body.query).digest('hex') !== CREATE_PR_HASH ||
    !('variables' in body) ||
    typeof body.variables !== 'object' ||
    body.variables === null ||
    !('input' in body.variables) ||
    typeof body.variables.input !== 'object' ||
    body.variables.input === null
  )
    return null;
  const input = body.variables.input as Record<string, unknown>;
  const allowedFields = new Set([
    'repositoryId',
    'baseRefName',
    'headRefName',
    'title',
    'body',
    'draft',
    'maintainerCanModify',
  ]);
  if (Object.keys(input).some((key) => !allowedFields.has(key))) return null;
  if (
    typeof input.repositoryId !== 'string' ||
    !input.repositoryId ||
    typeof input.headRefName !== 'string' ||
    !input.headRefName ||
    input.headRefName.includes(':')
  )
    return null;
  return input.repositoryId;
}

export function isAllowedGithubGraphqlRequest(
  body: unknown,
  repositories: readonly string[],
): boolean {
  if (
    typeof body !== 'object' ||
    body === null ||
    !('query' in body) ||
    typeof body.query !== 'string' ||
    !('variables' in body) ||
    typeof body.variables !== 'object' ||
    body.variables === null
  )
    return false;
  const queryHash = createHash('sha256').update(body.query).digest('hex');
  if (!READ_QUERY_HASHES.has(queryHash) && queryHash !== REPOSITORY_INFO_HASH) return false;
  const vars = body.variables as Record<string, unknown>;
  const repo = queryHash === REPOSITORY_INFO_HASH ? vars.name : vars.repo;
  if (typeof vars.owner !== 'string' || typeof repo !== 'string') return false;
  return repositories.includes(`${vars.owner}/${repo}`.toLowerCase());
}
