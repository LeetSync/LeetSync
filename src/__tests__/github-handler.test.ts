import GithubHandler from '../handlers/GithubHandler';
import type { QuestionDifficulty } from '../types/Question';

jest.mock('../constants', () => ({
  GITHUB_CLIENT_ID: 'test-client-id',
  GITHUB_CLIENT_SECRET: 'test-client-secret-placeholder',
  GITHUB_REDIRECT_URI: 'https://github.com/?referrer=leetsync',
}));

function createChromeStorageMock(initial: Record<string, any> = {}) {
  let store: Record<string, any> = { ...initial };
  const get = jest.fn((keys: string | string[] | null, cb?: (res: Record<string, any>) => void) => {
    const out: Record<string, any> = {};
    const list = Array.isArray(keys) ? keys : keys ? [keys] : Object.keys(store);
    list.forEach((k) => {
      if (Object.prototype.hasOwnProperty.call(store, k)) {
        out[k] = store[k];
      }
    });
    if (cb) {
      cb(out);
      return;
    }
    return Promise.resolve(out);
  });
  const set = jest.fn((items: Record<string, any>, cb?: () => void) => {
    Object.entries(items).forEach(([k, v]) => {
      if (v !== undefined) store[k] = v;
    });
    if (cb) {
      cb();
      return;
    }
    return Promise.resolve();
  });
  const remove = jest.fn((keys: string | string[], cb?: () => void) => {
    const list = Array.isArray(keys) ? keys : [keys];
    list.forEach((k) => delete store[k]);
    if (cb) {
      cb();
      return;
    }
    return Promise.resolve();
  });
  const clear = jest.fn((cb?: () => void) => {
    store = {};
    if (cb) {
      cb();
      return;
    }
    return Promise.resolve();
  });
  return {
    chrome: {
      runtime: { lastError: undefined as { message: string } | undefined },
      storage: { sync: { get, set, remove, clear } },
    },
    getStore: () => ({ ...store }),
    setDirect: (items: Record<string, any>) => {
      Object.entries(items).forEach(([k, v]) => {
        if (v !== undefined) store[k] = v;
      });
    },
    spies: { get, set, remove, clear },
  };
}

describe('GithubHandler utility methods', () => {
  beforeEach(() => {
    const { chrome } = createChromeStorageMock();
    (global as any).chrome = chrome;
  });

  it('returns correct file extension for a language', () => {
    const handler = new GithubHandler();
    expect(handler.getProblemExtension('Python')).toBe('.py');
    expect(handler.getProblemExtension('JavaScript')).toBe('.js');
  });

  it('returns correct difficulty color', () => {
    const handler = new GithubHandler();
    expect(handler.getDifficultyColor('Easy' as QuestionDifficulty)).toBe('brightgreen');
    expect(handler.getDifficultyColor('Medium' as QuestionDifficulty)).toBe('orange');
    expect(handler.getDifficultyColor('Hard' as QuestionDifficulty)).toBe('red');
  });

  it('creates a difficulty badge using the difficulty color', () => {
    const handler = new GithubHandler();
    const badge = handler.createDifficultyBadge('Medium' as QuestionDifficulty);
    expect(badge).toContain('img');
    expect(badge).toContain('Difficulty-Medium-orange');
  });

  it('loads token from storage', async () => {
    const { chrome } = createChromeStorageMock({ github_leetsync_token: 'abc' });
    (global as any).chrome = chrome;
    const handler = new GithubHandler();
    const token = await handler.loadTokenFromStorage();
    expect(token).toBe('abc');
  });

  it('returns empty string and preserves unrelated storage when token missing', async () => {
    const mock = createChromeStorageMock({
      leetcode_session: 'session-val',
      problemsSolved: { 'two-sum': { timestamp: 1 } },
      github_leetsync_repo: 'my-repo',
    });
    (global as any).chrome = mock.chrome;
    const handler = new GithubHandler();
    const token = await handler.loadTokenFromStorage();
    expect(token).toBe('');
    expect(mock.spies.clear).not.toHaveBeenCalled();
    expect(mock.getStore()).toEqual({
      leetcode_session: 'session-val',
      problemsSolved: { 'two-sum': { timestamp: 1 } },
      github_leetsync_repo: 'my-repo',
    });
  });
});

describe('GithubHandler OAuth token exchange, verification, and storage safety', () => {
  const originalFetch = (global as any).fetch;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    (global as any).fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('exchanges code with code_verifier, verifies user, and persists credentials atomically without clearing unrelated data', async () => {
    const mock = createChromeStorageMock({
      leetcode_session: 'lc-session',
      problemsSolved: { 'two-sum': { timestamp: 123 } },
      lastSolved: { slug: 'two-sum', timestamp: 123 },
      github_leetsync_repo: 'existing-repo',
      github_leetsync_subdirectory: 'leetcode',
    });
    (global as any).chrome = mock.chrome;

    let releaseSet!: () => void;
    mock.spies.set.mockImplementationOnce((items: Record<string, any>, cb?: () => void) => {
      setTimeout(() => {
        mock.setDirect(items);
        cb?.();
        releaseSet();
      }, 15);
      return undefined;
    });
    const setDone = new Promise<void>((resolve) => {
      releaseSet = resolve;
    });

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'gho_dummy_token_value', token_type: 'bearer' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ id: 42, login: 'octocat', url: 'https://api.github.com/users/octocat' }),
      });
    (global as any).fetch = fetchMock;

    const handler = new GithubHandler();
    const tokenRes = await handler.fetchAccessToken('dummy_code_xyz', 'dummy_verifier');
    expect(tokenRes).toEqual({ ok: true, accessToken: 'gho_dummy_token_value' });
    const userRes = await handler.fetchGithubUser('gho_dummy_token_value');
    expect(userRes).toEqual({
      ok: true,
      user: { id: 42, login: 'octocat', url: 'https://api.github.com/users/octocat' },
    });

    let resolved = false;
    const persistPromise = handler
      .persistVerifiedCredentials({ accessToken: 'gho_dummy_token_value', username: 'octocat' })
      .then((res) => {
        resolved = true;
        return res;
      });

    await new Promise((r) => setTimeout(r, 5));
    expect(resolved).toBe(false);

    const result = await persistPromise;
    await setDone;

    expect(result).toEqual({ ok: true });
    const tokenReqBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(tokenReqBody).toMatchObject({
      code: 'dummy_code_xyz',
      client_id: 'test-client-id',
      redirect_uri: 'https://github.com/?referrer=leetsync',
      code_verifier: 'dummy_verifier',
    });
    expect(mock.spies.clear).not.toHaveBeenCalled();
    expect(mock.spies.set).toHaveBeenCalledTimes(1);
    expect(mock.spies.set).toHaveBeenCalledWith(
      {
        github_leetsync_token: 'gho_dummy_token_value',
        github_username: 'octocat',
        github_leetsync_repo: null,
        github_leetsync_subdirectory: null,
      },
      expect.any(Function),
    );
    expect(mock.getStore().github_leetsync_token).toBe('gho_dummy_token_value');
    expect(mock.getStore().github_username).toBe('octocat');
    expect(mock.getStore().leetcode_session).toBe('lc-session');
    expect(mock.getStore().problemsSolved).toEqual({ 'two-sum': { timestamp: 123 } });
    expect(mock.getStore().github_leetsync_repo).toBeNull();
    expect(mock.getStore().github_leetsync_subdirectory).toBeNull();
  });

  it.each([
    ['incorrect_client_credentials', 200, { error: 'incorrect_client_credentials', error_description: 'secret bad' }],
    ['bad_verification_code', 200, { error: 'bad_verification_code', error_description: 'code expired' }],
    ['redirect_uri_mismatch', 200, { error: 'redirect_uri_mismatch', error_description: 'mismatch' }],
    ['http_error', 401, { message: 'Unauthorized' }],
    ['http_error', 403, { message: 'Forbidden' }],
    ['Not_Found', 404, { error: 'Not_Found' }],
    ['http_error', 500, { message: 'Internal Server Error' }],
    ['missing_access_token', 200, { scope: 'repo' }],
    ['missing_access_token', 200, { access_token: '   ' }],
  ])(
    'rejects failed token exchange (%s, HTTP %i) without saving token or leaking secrets',
    async (expectedError, status, body) => {
      const mock = createChromeStorageMock({ leetcode_session: 'lc-session' });
      (global as any).chrome = mock.chrome;
      const fetchMock = jest.fn().mockResolvedValueOnce({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      });
      (global as any).fetch = fetchMock;

      const handler = new GithubHandler();
      const result = await handler.fetchAccessToken('dummy_sensitive_code_123');

      expect(result).toEqual({ ok: false, error: expectedError, status });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(mock.spies.set).not.toHaveBeenCalled();
      expect(mock.spies.clear).not.toHaveBeenCalled();
      expect(mock.getStore()).toEqual({ leetcode_session: 'lc-session' });
      const logged = JSON.stringify((console.error as jest.Mock).mock.calls);
      expect(logged).not.toContain('dummy_sensitive_code_123');
      expect(logged).not.toContain('test-client-secret-placeholder');
      expect(logged).not.toContain('secret bad');
    },
  );

  it('handles non-JSON token responses and network rejections safely', async () => {
    const mock = createChromeStorageMock({ leetcode_session: 'lc-session' });
    (global as any).chrome = mock.chrome;

    (global as any).fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    });
    const handler = new GithubHandler();
    expect(await handler.fetchAccessToken('dummy_code')).toEqual({
      ok: false,
      error: 'invalid_response',
      status: 502,
    });

    (global as any).fetch = jest.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await handler.fetchAccessToken('dummy_code')).toEqual({
      ok: false,
      error: 'network_error',
    });
    expect(mock.spies.set).not.toHaveBeenCalled();
    expect(mock.spies.clear).not.toHaveBeenCalled();
  });

  it('returns unauthorized from fetchGithubUser on HTTP 401 without modifying storage', async () => {
    const mock = createChromeStorageMock({
      github_leetsync_token: 'old-token',
      github_username: 'octocat',
      leetcode_session: 'lc-session',
      problemsSolved: { 'two-sum': { timestamp: 1 } },
      lastSolved: { slug: 'two-sum', timestamp: 1 },
      github_leetsync_repo: 'my-repo',
    });
    (global as any).chrome = mock.chrome;
    (global as any).fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ message: 'Bad credentials' }),
    });

    const handler = new GithubHandler();
    const res = await handler.fetchGithubUser('old-token');

    expect(res).toEqual({ ok: false, error: 'unauthorized', status: 401 });
    expect(mock.spies.clear).not.toHaveBeenCalled();
    expect(mock.spies.remove).not.toHaveBeenCalled();
    expect(mock.spies.set).not.toHaveBeenCalled();
    expect(mock.getStore()).toEqual({
      github_leetsync_token: 'old-token',
      github_username: 'octocat',
      leetcode_session: 'lc-session',
      problemsSolved: { 'two-sum': { timestamp: 1 } },
      lastSolved: { slug: 'two-sum', timestamp: 1 },
      github_leetsync_repo: 'my-repo',
    });
  });

  it('rejects HTTP 403 rate-limit response from /user without saving undefined username or clearing credentials', async () => {
    const mock = createChromeStorageMock({
      github_leetsync_token: 'existing-token',
      github_username: 'octocat',
      leetcode_session: 'lc-session',
    });
    (global as any).chrome = mock.chrome;
    (global as any).fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ message: 'API rate limit exceeded' }),
    });

    const handler = new GithubHandler();
    expect(await handler.fetchGithubUser('existing-token')).toEqual({
      ok: false,
      error: 'user_verification_failed',
      status: 403,
    });
    expect(mock.spies.set).not.toHaveBeenCalled();
    expect(mock.spies.remove).not.toHaveBeenCalled();
    expect(mock.spies.clear).not.toHaveBeenCalled();
  });

  it('returns storage_error when persisting verified credentials fails', async () => {
    const mock = createChromeStorageMock({ leetcode_session: 'lc-session' });
    mock.spies.set.mockImplementationOnce((_items: Record<string, any>, cb?: () => void) => {
      mock.chrome.runtime.lastError = { message: 'QUOTA_BYTES exceeded' };
      cb?.();
      mock.chrome.runtime.lastError = undefined;
      return undefined;
    });
    (global as any).chrome = mock.chrome;

    const handler = new GithubHandler();
    expect(
      await handler.persistVerifiedCredentials({
        accessToken: 'gho_valid_dummy',
        username: 'octocat',
      }),
    ).toEqual({ ok: false, error: 'storage_error' });
  });

  it('aborts persistVerifiedCredentials without writing if canCommit returns false after async read', async () => {
    const mock = createChromeStorageMock({
      github_leetsync_token: 'existing-token',
      github_username: 'existing-user',
      github_leetsync_repo: 'existing-repo',
    });
    (global as any).chrome = mock.chrome;

    const handler = new GithubHandler();
    expect(
      await handler.persistVerifiedCredentials(
        { accessToken: 'new-token', username: 'new-user' },
        { canCommit: () => false },
      ),
    ).toEqual({ ok: false, error: 'superseded' });
    expect(mock.spies.set).not.toHaveBeenCalled();
    expect(mock.getStore()).toEqual({
      github_leetsync_token: 'existing-token',
      github_username: 'existing-user',
      github_leetsync_repo: 'existing-repo',
    });
  });

  it('rejects empty tokens in fetchGithubUser without making a network request', async () => {
    const fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    const handler = new GithubHandler();
    expect(await handler.fetchGithubUser('')).toEqual({
      ok: false,
      error: 'user_verification_failed',
    });
    expect(await handler.fetchGithubUser(undefined as any)).toEqual({
      ok: false,
      error: 'user_verification_failed',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('checkIfRepoExists handles missing token, non-ok status, and network failure cleanly', async () => {
    const emptyMock = createChromeStorageMock({});
    (global as any).chrome = emptyMock.chrome;
    const fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    const handlerEmpty = new GithubHandler();
    expect(await handlerEmpty.checkIfRepoExists('octocat/repo')).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    const mock = createChromeStorageMock({ github_leetsync_token: 'tok' });
    (global as any).chrome = mock.chrome;
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const handler = new GithubHandler();
    expect(await handler.checkIfRepoExists('octocat/repo')).toBe(false);

    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ message: 'Not Found' }) });
    expect(await handler.checkIfRepoExists('octocat/repo')).toBe(false);

    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ id: 1, private: true }) });
    expect(await handler.checkIfRepoExists('octocat/private-repo')).toBe(true);
  });

  it('keeps existing valid credentials when a different candidate token fails /user with HTTP 401', async () => {
    const mock = createChromeStorageMock({
      github_leetsync_token: 'existing-valid-token',
      github_username: 'existing-account',
      leetcode_session: 'existing-session',
      problemsSolved: { 'two-sum': { timestamp: 1 } },
      lastSolved: { slug: 'two-sum', timestamp: 1 },
      github_leetsync_repo: 'existing-repo',
      github_leetsync_subdirectory: 'folder-a',
    });
    (global as any).chrome = mock.chrome;
    (global as any).fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ message: 'Bad credentials' }),
    });

    const handler = new GithubHandler();
    const res = await handler.fetchGithubUser('bad-candidate-token');

    expect(res).toEqual({ ok: false, error: 'unauthorized', status: 401 });
    expect(mock.spies.clear).not.toHaveBeenCalled();
    expect(mock.spies.remove).not.toHaveBeenCalled();
    expect(mock.spies.set).not.toHaveBeenCalled();
    expect(mock.getStore()).toEqual({
      github_leetsync_token: 'existing-valid-token',
      github_username: 'existing-account',
      leetcode_session: 'existing-session',
      problemsSolved: { 'two-sum': { timestamp: 1 } },
      lastSolved: { slug: 'two-sum', timestamp: 1 },
      github_leetsync_repo: 'existing-repo',
      github_leetsync_subdirectory: 'folder-a',
    });
  });

  it('keeps fetchGithubUser side-effect-free on HTTP 401 even if token matches stored token or storage changes mid-flight', async () => {
    const mock = createChromeStorageMock({
      github_leetsync_token: 'token-1',
      github_username: 'account-1',
      leetcode_session: 'lc-session',
      github_leetsync_repo: 'my-repo',
    });
    (global as any).chrome = mock.chrome;

    let releaseUser!: (value: any) => void;
    (global as any).fetch = jest.fn().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseUser = resolve;
        }),
    );

    const handler = new GithubHandler();
    const pending = handler.fetchGithubUser('token-1');

    // Simulate another valid login updating storage while /user is in flight.
    mock.setDirect({ github_leetsync_token: 'token-2', github_username: 'account-2' });
    releaseUser({
      ok: false,
      status: 401,
      json: async () => ({ message: 'Bad credentials' }),
    });

    await pending;
    expect(mock.spies.clear).not.toHaveBeenCalled();
    expect(mock.spies.remove).not.toHaveBeenCalled();
    expect(mock.spies.set).not.toHaveBeenCalled();
    expect(mock.getStore()).toEqual({
      github_leetsync_token: 'token-2',
      github_username: 'account-2',
      leetcode_session: 'lc-session',
      github_leetsync_repo: 'my-repo',
    });
  });

  it('preserves repo and subdirectory when reauthenticating the same account (case-insensitive)', async () => {
    const mock = createChromeStorageMock({
      github_leetsync_token: 'old-token',
      github_username: 'OctoCat',
      github_leetsync_repo: 'repo-a',
      github_leetsync_subdirectory: 'folder-a',
      leetcode_session: 'lc-session',
      problemsSolved: { 'two-sum': { timestamp: 1 } },
    });
    (global as any).chrome = mock.chrome;

    const handler = new GithubHandler();
    expect(
      await handler.persistVerifiedCredentials({ accessToken: 'new-token', username: 'octocat' }),
    ).toEqual({ ok: true });
    expect(mock.spies.remove).not.toHaveBeenCalled();
    expect(mock.getStore()).toMatchObject({
      github_leetsync_token: 'new-token',
      github_username: 'octocat',
      github_leetsync_repo: 'repo-a',
      github_leetsync_subdirectory: 'folder-a',
      leetcode_session: 'lc-session',
      problemsSolved: { 'two-sum': { timestamp: 1 } },
    });
  });

  it('clears repo and subdirectory atomically in the same storage.sync.set when switching accounts', async () => {
    const mock = createChromeStorageMock({
      github_leetsync_token: 'token-a',
      github_username: 'account-A',
      github_leetsync_repo: 'repo-A',
      github_leetsync_subdirectory: 'folder-A',
      leetcode_session: 'lc-session',
      problemsSolved: { 'two-sum': { timestamp: 1 } },
      lastSolved: { slug: 'two-sum', timestamp: 1 },
    });
    (global as any).chrome = mock.chrome;

    const handler = new GithubHandler();
    expect(
      await handler.persistVerifiedCredentials({ accessToken: 'token-b', username: 'account-B' }),
    ).toEqual({ ok: true });
    expect(mock.spies.remove).not.toHaveBeenCalled();
    expect(mock.spies.set).toHaveBeenCalledTimes(1);
    expect(mock.spies.set).toHaveBeenCalledWith(
      {
        github_leetsync_token: 'token-b',
        github_username: 'account-B',
        github_leetsync_repo: null,
        github_leetsync_subdirectory: null,
      },
      expect.any(Function),
    );
    expect(mock.getStore()).toEqual({
      github_leetsync_token: 'token-b',
      github_username: 'account-B',
      github_leetsync_repo: null,
      github_leetsync_subdirectory: null,
      leetcode_session: 'lc-session',
      problemsSolved: { 'two-sum': { timestamp: 1 } },
      lastSolved: { slug: 'two-sum', timestamp: 1 },
    });
  });

  it('clears repo binding when previous account username is missing (partial state)', async () => {
    const mock = createChromeStorageMock({
      github_leetsync_token: 'old-token',
      github_leetsync_repo: 'orphan-repo',
      github_leetsync_subdirectory: 'orphan-dir',
      leetcode_session: 'lc-session',
    });
    (global as any).chrome = mock.chrome;

    const handler = new GithubHandler();
    expect(
      await handler.persistVerifiedCredentials({ accessToken: 'new-token', username: 'account-B' }),
    ).toEqual({ ok: true });
    expect(mock.getStore().github_leetsync_repo).toBeNull();
    expect(mock.getStore().github_leetsync_subdirectory).toBeNull();
    expect(mock.getStore().leetcode_session).toBe('lc-session');
  });

  it('preserves previous valid credentials and repo binding if atomic account-switch set fails', async () => {
    const mock = createChromeStorageMock({
      github_leetsync_token: 'token-a',
      github_username: 'account-A',
      github_leetsync_repo: 'repo-A',
      github_leetsync_subdirectory: 'folder-A',
      leetcode_session: 'lc-session',
    });
    mock.spies.set.mockImplementationOnce((_items: Record<string, any>, cb?: () => void) => {
      mock.chrome.runtime.lastError = { message: 'QUOTA_BYTES exceeded' };
      cb?.();
      mock.chrome.runtime.lastError = undefined;
      return undefined;
    });
    (global as any).chrome = mock.chrome;

    const handler = new GithubHandler();
    expect(
      await handler.persistVerifiedCredentials({ accessToken: 'token-b', username: 'account-B' }),
    ).toEqual({ ok: false, error: 'storage_error' });
    expect(mock.spies.remove).not.toHaveBeenCalled();
    expect(mock.getStore()).toEqual({
      github_leetsync_token: 'token-a',
      github_username: 'account-A',
      github_leetsync_repo: 'repo-A',
      github_leetsync_subdirectory: 'folder-A',
      leetcode_session: 'lc-session',
    });
  });

  it('submit refreshes credentials from storage and aborts if repo was invalidated after construction', async () => {
    const mock = createChromeStorageMock({
      github_leetsync_token: 'token-a',
      github_username: 'account-A',
      github_leetsync_repo: 'repo-A',
    });
    (global as any).chrome = mock.chrome;
    const fetchMock = jest.fn();
    (global as any).fetch = fetchMock;

    const handler = new GithubHandler();
    // Simulate account switch clearing repo while LeetCode tab stays open.
    mock.setDirect({
      github_leetsync_token: 'token-b',
      github_username: 'account-B',
      github_leetsync_repo: null,
      github_leetsync_subdirectory: null,
    });

    const pushed = await handler.submit({
      statusCode: 10,
      lang: { verboseName: 'Python3', name: 'python3' },
      question: { titleSlug: 'two-sum', questionFrontendId: '1', title: 'Two Sum', content: '', difficulty: 'Easy', questionId: '1' },
      code: 'pass',
      memory: 1,
      memoryDisplay: '1 MB',
      memoryPercentile: 50,
      runtime: 1,
      runtimeDisplay: '1 ms',
      runtimePercentile: 50,
    } as any);

    expect(pushed).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed with zero uploads when refreshCredentials fails after an account switch', async () => {
    const mock = createChromeStorageMock({
      github_leetsync_token: 'token-a',
      github_username: 'account-A',
      github_leetsync_repo: 'repo-A',
    });
    (global as any).chrome = mock.chrome;
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ message: 'Not Found' }),
    });
    (global as any).fetch = fetchMock;

    const handler = new GithubHandler();
    // Account switched to B and repository binding invalidated.
    mock.setDirect({
      github_leetsync_token: 'token-b',
      github_username: 'account-B',
      github_leetsync_repo: null,
      github_leetsync_subdirectory: null,
    });

    // Force refreshCredentials' chrome.storage.sync.get call to fail.
    mock.spies.get.mockImplementationOnce((_keys: any, cb?: (res: Record<string, any>) => void) => {
      mock.chrome.runtime.lastError = { message: 'sync storage unavailable' };
      cb?.({});
      mock.chrome.runtime.lastError = undefined;
      return undefined;
    });

    const pushed = await handler.submit({
      statusCode: 10,
      lang: { verboseName: 'Python3', name: 'python3' },
      question: {
        titleSlug: 'two-sum',
        questionFrontendId: '1',
        title: 'Two Sum',
        content: '<p>desc</p>',
        difficulty: 'Easy',
        questionId: '1',
      },
      code: 'pass',
      memory: 1,
      memoryDisplay: '1 MB',
      memoryPercentile: 50,
      runtime: 1,
      runtimeDisplay: '1 ms',
      runtimePercentile: 50,
    } as any);

    expect(pushed).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('submit awaits fresh async credential load before proceeding', async () => {
    const mock = createChromeStorageMock({
      github_leetsync_token: 'tok',
      github_username: 'octocat',
      github_leetsync_repo: 'repo',
    });
    (global as any).chrome = mock.chrome;
    const handler = new GithubHandler();
    mock.spies.get.mockImplementationOnce((_keys: any, cb?: (res: Record<string, any>) => void) => {
      setTimeout(() => cb?.(mock.getStore()), 15);
      return undefined;
    });

    const ok = await handler.submit({ statusCode: 20 } as any);
    expect(ok).toBe(false);
    expect(mock.spies.get).toHaveBeenCalledTimes(2);
  });
});
