import fs from 'fs';
import path from 'path';
import { webcrypto } from 'crypto';
import { TextEncoder as NodeTextEncoder, TextDecoder as NodeTextDecoder } from 'util';
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  AUTH_ERROR_KEY,
  buildAuthorizationUrl,
  computeCodeChallenge,
  getCallbackUrlPattern,
  getOAuthError,
  GITHUB_OAUTH_ISSUER,
  handleOAuthCallback,
  isCandidateCallbackUrl,
  OAUTH_STATE_TTL_MS,
  PENDING_AUTH_KEY,
  PendingOAuthAttempt,
  resetOAuthCoordinatorForTests,
  startGithubOAuth,
  timingSafeEqual,
  validateOAuthCallback,
} from '../utils/github-oauth';
import { AuthorizeWithGithub } from '../modules/CompleteAuthentication';
import PopupPage from '../pages/popup';

jest.mock('../constants', () => ({
  GITHUB_CLIENT_ID: 'test-client-id',
  GITHUB_CLIENT_SECRET: 'test-client-secret-placeholder',
  GITHUB_REDIRECT_URI: 'https://github.com/?referrer=leetsync',
}));

// Jest 27 (react-scripts 5) cannot resolve @chakra-ui/react v2 subpath exports.
jest.mock('@chakra-ui/react', () => {
  const ReactActual = require('react');
  const wrap = (tag: string) => ({ children, onClick, isDisabled, role, ...rest }: any) => {
    const props: any = { onClick, role };
    if (tag === 'button') props.disabled = Boolean(isDisabled);
    return ReactActual.createElement(tag, props, children);
  };
  return {
    Box: wrap('div'),
    Button: wrap('button'),
    CircularProgress: () => ReactActual.createElement('div', null, 'Loading'),
    Container: wrap('div'),
    FormControl: wrap('div'),
    FormErrorMessage: wrap('div'),
    FormHelperText: wrap('div'),
    Heading: wrap('h2'),
    Input: (props: any) => ReactActual.createElement('input', { value: props.value, onChange: props.onChange }),
    InputGroup: wrap('div'),
    Link: wrap('a'),
    Text: wrap('p'),
    VStack: wrap('div'),
    HStack: wrap('div'),
    Image: () => null,
    IconButton: wrap('button'),
    Tooltip: wrap('div'),
    Avatar: () => null,
    Badge: wrap('span'),
    ButtonGroup: wrap('div'),
    Code: wrap('code'),
    Divider: () => null,
    Menu: wrap('div'),
    MenuButton: wrap('button'),
    MenuGroup: wrap('div'),
    MenuItem: wrap('button'),
    MenuList: wrap('div'),
    Popover: wrap('div'),
    PopoverArrow: () => null,
    PopoverBody: wrap('div'),
    PopoverCloseButton: wrap('button'),
    PopoverContent: wrap('div'),
    PopoverFooter: wrap('div'),
    PopoverHeader: wrap('div'),
    PopoverTrigger: wrap('div'),
    Tag: wrap('span'),
  };
});

jest.mock('../modules/Dashboard', () => () =>
  require('react').createElement('div', null, 'MockDashboard'),
);
jest.mock('../modules/Footer', () => ({ Footer: () => null }));
jest.mock('../components/Logo', () => () => null);

const REDIRECT_URI = 'https://github.com/?referrer=leetsync';

function ensureWebCrypto() {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: webcrypto,
    });
  }
  if (typeof globalThis.TextEncoder === 'undefined') {
    (globalThis as any).TextEncoder = NodeTextEncoder;
    (globalThis as any).TextDecoder = NodeTextDecoder;
  }
}

function createArea(initial: Record<string, any> = {}) {
  let store: Record<string, any> = { ...initial };
  return {
    getStore: () => ({ ...store }),
    area: {
      get: jest.fn((keys: string | string[] | null, cb?: (res: Record<string, any>) => void) => {
        const out: Record<string, any> = {};
        const list = Array.isArray(keys) ? keys : keys ? [keys] : Object.keys(store);
        list.forEach((k) => {
          if (Object.prototype.hasOwnProperty.call(store, k)) out[k] = store[k];
        });
        if (cb) {
          cb(out);
          return;
        }
        return Promise.resolve(out);
      }),
      set: jest.fn((items: Record<string, any>, cb?: () => void) => {
        Object.entries(items).forEach(([k, v]) => {
          if (v !== undefined) store[k] = v;
        });
        if (cb) {
          cb();
          return;
        }
        return Promise.resolve();
      }),
      remove: jest.fn((keys: string | string[], cb?: () => void) => {
        const list = Array.isArray(keys) ? keys : [keys];
        list.forEach((k) => delete store[k]);
        if (cb) {
          cb();
          return;
        }
        return Promise.resolve();
      }),
      clear: jest.fn((cb?: () => void) => {
        store = {};
        if (cb) {
          cb();
          return;
        }
        return Promise.resolve();
      }),
      onChanged: {
        addListener: jest.fn(),
      },
    },
  };
}

function setupChromeEnv(syncInit: Record<string, any> = {}, sessionInit: Record<string, any> = {}) {
  const sync = createArea(syncInit);
  const session = createArea(sessionInit);
  const storageListeners: Array<
    (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void
  > = [];
  const webRequestListeners: Array<{
    fn: (details: any) => void;
    filter: { urls: string[]; types?: string[] };
  }> = [];
  const messageListeners: Array<(req: any, sender: any, sendResponse: any) => boolean | void> = [];
  let nextTabId = 10;

  const chromeMock = {
    runtime: {
      lastError: undefined as { message: string } | undefined,
      onMessage: {
        addListener: jest.fn((fn: any) => messageListeners.push(fn)),
      },
      sendMessage: jest.fn((msg: any, cb?: (res: any) => void) => {
        cb?.({ ok: true });
      }),
    },
    action: {
      setIcon: jest.fn((_opts: any, cb?: () => void) => cb?.()),
    },
    cookies: {
      get: jest.fn((_opts: any, cb: (cookie: any) => void) => cb(null)),
      onChanged: { addListener: jest.fn() },
    },
    tabs: {
      create: jest.fn((opts: any, cb: (tab: any) => void) => {
        cb({ id: nextTabId++, url: opts.url });
      }),
      update: jest.fn((tabId: number, opts: any, cb?: (tab: any) => void) => {
        cb?.({ id: tabId, url: opts.url });
      }),
      remove: jest.fn((_tabId: number, cb?: () => void) => {
        cb?.();
      }),
      query: jest.fn((_q: any, cb: (tabs: any[]) => void) => cb([])),
      sendMessage: jest.fn(),
    },
    webRequest: {
      onBeforeRequest: {
        addListener: jest.fn((fn: any, filter: any) => {
          webRequestListeners.push({ fn, filter });
        }),
      },
      onCompleted: {
        addListener: jest.fn(),
      },
    },
    storage: {
      sync: sync.area,
      session: session.area,
      onChanged: {
        addListener: jest.fn((fn: any) => storageListeners.push(fn)),
        removeListener: jest.fn((fn: any) => {
          const idx = storageListeners.indexOf(fn);
          if (idx >= 0) storageListeners.splice(idx, 1);
        }),
      },
    },
  };

  (global as any).chrome = chromeMock;
  return { chromeMock, sync, session, storageListeners, webRequestListeners, messageListeners };
}

function makePending(overrides: Partial<PendingOAuthAttempt> = {}): PendingOAuthAttempt {
  return {
    attemptId: 'attempt-1',
    state: 'valid-state-token-123456',
    codeVerifier: 'valid-pkce-verifier-123456',
    tabId: 10,
    createdAt: 1_000_000,
    status: 'pending',
    ...overrides,
  };
}

describe('OAuth URL, PKCE, and callback validation', () => {
  beforeAll(() => {
    ensureWebCrypto();
  });

  it('encodes redirect_uri, state, and S256 PKCE parameters safely', async () => {
    const challenge = await computeCodeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
    expect(challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');

    const authUrl = new URL(
      buildAuthorizationUrl({
        clientId: 'cid',
        redirectUri: 'https://github.com/?referrer=leetsync&extra=1',
        state: 'state+with=chars',
        codeChallenge: challenge,
      }),
    );
    expect(authUrl.origin + authUrl.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(authUrl.searchParams.get('client_id')).toBe('cid');
    expect(authUrl.searchParams.get('redirect_uri')).toBe(
      'https://github.com/?referrer=leetsync&extra=1',
    );
    expect(authUrl.searchParams.get('scope')).toBe('repo');
    expect(authUrl.searchParams.get('state')).toBe('state+with=chars');
    expect(authUrl.searchParams.get('code_challenge')).toBe(challenge);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('derives minimal callback match pattern and rejects unrelated paths', () => {
    expect(getCallbackUrlPattern(REDIRECT_URI)).toBe('https://github.com/*');
    expect(isCandidateCallbackUrl('https://github.com/?referrer=leetsync&code=abc', REDIRECT_URI)).toBe(true);
    expect(isCandidateCallbackUrl('https://github.com/?referrer=leetsync&error=access_denied', REDIRECT_URI)).toBe(true);
    expect(isCandidateCallbackUrl('https://github.com/feed', REDIRECT_URI)).toBe(false);
    expect(isCandidateCallbackUrl('https://github.com/org/repo?code=abc', REDIRECT_URI)).toBe(false);
    expect(isCandidateCallbackUrl('https://evil.example/?referrer=leetsync&code=abc', REDIRECT_URI)).toBe(false);
  });

  it('accepts valid callback with matching issuer and rejects bad code/referrer/state/iss/origin/path/tab/expiry', () => {
    const pending = makePending();
    const now = pending.createdAt + 1000;

    expect(
      validateOAuthCallback(
        `https://github.com/?referrer=leetsync&code=abc&state=${pending.state}&iss=${encodeURIComponent(GITHUB_OAUTH_ISSUER)}`,
        10,
        pending,
        REDIRECT_URI,
        now,
      ),
    ).toEqual({
      kind: 'ok',
      code: 'abc',
      codeVerifier: pending.codeVerifier,
      attemptId: pending.attemptId,
    });

    // Without iss parameter
    expect(
      validateOAuthCallback(
        `https://github.com/?referrer=leetsync&code=abc&state=${pending.state}`,
        10,
        pending,
        REDIRECT_URI,
        now,
      ).kind,
    ).toBe('ok');

    // Missing code
    expect(
      validateOAuthCallback(
        `https://github.com/?referrer=leetsync&code=&state=${pending.state}`,
        10,
        pending,
        REDIRECT_URI,
        now,
      ),
    ).toMatchObject({ kind: 'error', error: 'missing_code' });

    // Wrong referrer
    expect(
      validateOAuthCallback(
        `https://github.com/?referrer=other&code=abc&state=${pending.state}`,
        10,
        pending,
        REDIRECT_URI,
        now,
      ).kind,
    ).toBe('ignore');

    // Missing referrer
    expect(
      validateOAuthCallback(
        `https://github.com/?code=abc&state=${pending.state}`,
        10,
        pending,
        REDIRECT_URI,
        now,
      ).kind,
    ).toBe('ignore');

    // Missing or wrong state
    expect(
      validateOAuthCallback(
        'https://github.com/?referrer=leetsync&code=abc',
        10,
        pending,
        REDIRECT_URI,
        now,
      ).kind,
    ).toBe('ignore');
    expect(
      validateOAuthCallback(
        'https://github.com/?referrer=leetsync&code=abc&state=wrong-state-value-999999',
        10,
        pending,
        REDIRECT_URI,
        now,
      ).kind,
    ).toBe('ignore');

    // Wrong issuer (RFC 9207 mix-up)
    expect(
      validateOAuthCallback(
        `https://github.com/?referrer=leetsync&code=abc&state=${pending.state}&iss=https://evil.example`,
        10,
        pending,
        REDIRECT_URI,
        now,
      ).kind,
    ).toBe('ignore');

    // Unrelated origin / path
    expect(
      validateOAuthCallback(
        `https://evil.example/?referrer=leetsync&code=abc&state=${pending.state}`,
        10,
        pending,
        REDIRECT_URI,
        now,
      ).kind,
    ).toBe('ignore');
    expect(
      validateOAuthCallback(
        `https://github.com/settings?referrer=leetsync&code=abc&state=${pending.state}`,
        10,
        pending,
        REDIRECT_URI,
        now,
      ).kind,
    ).toBe('ignore');

    // Wrong tab / negative tabId
    expect(
      validateOAuthCallback(
        `https://github.com/?referrer=leetsync&code=abc&state=${pending.state}`,
        99,
        pending,
        REDIRECT_URI,
        now,
      ).kind,
    ).toBe('ignore');
    expect(
      validateOAuthCallback(
        `https://github.com/?referrer=leetsync&code=abc&state=${pending.state}`,
        -1,
        pending,
        REDIRECT_URI,
        now,
      ).kind,
    ).toBe('ignore');

    // Unsolicited callback (no pending attempt)
    expect(
      validateOAuthCallback(
        `https://github.com/?referrer=leetsync&code=abc&state=${pending.state}`,
        10,
        null,
        REDIRECT_URI,
        now,
      ).kind,
    ).toBe('ignore');

    // Expired state
    expect(
      validateOAuthCallback(
        `https://github.com/?referrer=leetsync&code=abc&state=${pending.state}`,
        10,
        pending,
        REDIRECT_URI,
        pending.createdAt + OAUTH_STATE_TTL_MS + 1,
      ),
    ).toMatchObject({ kind: 'error', error: 'expired_state' });

    // User denied authorization
    expect(
      validateOAuthCallback(
        `https://github.com/?referrer=leetsync&error=access_denied&state=${pending.state}`,
        10,
        pending,
        REDIRECT_URI,
        now,
      ),
    ).toMatchObject({
      kind: 'error',
      error: 'access_denied',
      message: 'GitHub authorization was denied. Please try again to finish setup.',
    });

    // Malicious/oversized error code is sanitized
    expect(
      validateOAuthCallback(
        `https://github.com/?referrer=leetsync&error=${'x'.repeat(100)}&state=${pending.state}`,
        10,
        pending,
        REDIRECT_URI,
        now,
      ),
    ).toMatchObject({ kind: 'error', error: 'oauth_error' });

    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('OAuth callback orchestration, replay protection, and initiation', () => {
  beforeAll(() => {
    ensureWebCrypto();
  });

  beforeEach(() => {
    resetOAuthCoordinatorForTests();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('prevents duplicate token exchanges and replays across concurrent callbacks and worker restarts', async () => {
    const pending = makePending();
    const { sync, session } = setupChromeEnv(
      { leetcode_session: 'lc-session' },
      { [PENDING_AUTH_KEY]: pending },
    );

    let finishToken!: (val: any) => void;
    const origFetch = (global as any).fetch;
    const fetchMock = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<any>((resolve) => {
            finishToken = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ id: 1, login: 'octocat', url: '' }),
      });
    (global as any).fetch = fetchMock;

    try {
      const callbackUrl = `https://github.com/?referrer=leetsync&code=single_use_code&state=${pending.state}`;
      const first = handleOAuthCallback(callbackUrl, 10, {
        redirectUri: REDIRECT_URI,
        now: pending.createdAt + 1000,
      });
      const duplicate = handleOAuthCallback(callbackUrl, 10, {
        redirectUri: REDIRECT_URI,
        now: pending.createdAt + 1000,
      });

      await waitFor(() => expect(finishToken).toBeDefined());

      finishToken({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok' }),
      });
      expect(await first).toBe('success');
      expect(await duplicate).toBe('ignored');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).code_verifier).toBe(pending.codeVerifier);
      expect(sync.getStore()).toMatchObject({
        github_leetsync_token: 'tok',
        github_username: 'octocat',
        leetcode_session: 'lc-session',
      });
      expect(session.getStore()[PENDING_AUTH_KEY]).toBeUndefined();
      expect(session.getStore()[AUTH_ERROR_KEY]).toBeUndefined();

      // Replay after completion is also ignored.
      const postSuccessReplay = await handleOAuthCallback(callbackUrl, 10, {
        redirectUri: REDIRECT_URI,
        now: pending.createdAt + 2000,
      });
      expect(postSuccessReplay).toBe('ignored');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Simulate service worker restart seeing persisted status: 'exchanging'.
      resetOAuthCoordinatorForTests();
      session.area.set({
        [PENDING_AUTH_KEY]: makePending({
          attemptId: 'attempt-restarted',
          status: 'exchanging',
          exchangingAt: pending.createdAt + 500,
        }),
      });
      const afterRestartReplay = await handleOAuthCallback(callbackUrl, 10, {
        redirectUri: REDIRECT_URI,
        now: pending.createdAt + 1500,
      });
      expect(afterRestartReplay).toBe('ignored');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      (global as any).fetch = origFetch;
    }
  });

  it('persists pending attempt with tabId BEFORE navigating tab, and supports repeated login attempts without clobbering', async () => {
    const { chromeMock, session } = setupChromeEnv();
    const callOrder: string[] = [];

    chromeMock.tabs.create.mockImplementation((opts: any, cb: (tab: any) => void) => {
      callOrder.push(`create:${opts.url}`);
      cb({ id: callOrder.filter((c) => c.startsWith('create:')).length + 19, url: opts.url });
    });
    session.area.set.mockImplementation((items: Record<string, any>, cb?: () => void) => {
      callOrder.push('session.set');
      const cur = items[PENDING_AUTH_KEY];
      if (cur) {
        (session as any).__last = cur;
      }
      cb?.();
      return undefined;
    });
    chromeMock.tabs.update.mockImplementation((_tabId: number, _opts: any, cb?: (tab: any) => void) => {
      callOrder.push('tabs.update');
      cb?.({});
    });

    const res1 = await startGithubOAuth('cid', REDIRECT_URI);
    expect(res1).toEqual({ ok: true });
    expect(callOrder).toEqual(['create:about:blank', 'session.set', 'tabs.update']);
  });

  it('prevents a superseded attempt succeeding after a newer attempt starts from overwriting credentials or clearing newer pending state', async () => {
    const env = setupChromeEnv({
      github_leetsync_token: 'existing-token',
      github_username: 'existing-user',
      github_leetsync_repo: 'existing-repo',
      leetcode_session: 'lc-session',
    });
    const origFetch = (global as any).fetch;
    let resolveTokenA!: (v: any) => void;
    (global as any).fetch = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveTokenA = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ id: 1, login: 'account-A', url: '' }),
      });

    try {
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptA: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];

      const cbA = handleOAuthCallback(
        `https://github.com/?referrer=leetsync&code=code-A&state=${attemptA.state}`,
        attemptA.tabId,
        { redirectUri: REDIRECT_URI },
      );
      await waitFor(() => expect(resolveTokenA).toBeDefined());

      // Start attempt B while attempt A's token exchange is still in flight.
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptB: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      expect(attemptB.attemptId).not.toBe(attemptA.attemptId);

      // Now attempt A finishes successfully — must be ignored!
      resolveTokenA({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'token-A' }),
      });
      expect(await cbA).toBe('ignored');
      expect(env.session.getStore()[PENDING_AUTH_KEY]?.attemptId).toBe(attemptB.attemptId);
      expect(env.sync.getStore()).toMatchObject({
        github_leetsync_token: 'existing-token',
        github_username: 'existing-user',
        github_leetsync_repo: 'existing-repo',
        leetcode_session: 'lc-session',
      });
    } finally {
      (global as any).fetch = origFetch;
    }
  });

  it('prevents a superseded attempt from publishing stale errors or clearing a newer attempt error', async () => {
    const env = setupChromeEnv();
    const origFetch = (global as any).fetch;
    let resolveTokenA!: (v: any) => void;
    let resolveTokenB!: (v: any) => void;
    let resolveTokenA2!: (v: any) => void;
    (global as any).fetch = jest.fn((url: string, init: any) => {
      if (url.includes('access_token')) {
        const body = JSON.parse(init.body);
        if (body.code === 'code-A') return new Promise((r) => (resolveTokenA = r));
        if (body.code === 'code-A2') return new Promise((r) => (resolveTokenA2 = r));
        if (body.code === 'code-B2') return new Promise((r) => (resolveTokenB = r));
      }
      if (url.endsWith('/user')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ id: 1, login: 'user-A', url: '' }) });
      }
      return Promise.reject(new Error('unexpected fetch'));
    });

    try {
      // Subcase 2a: A fails with bad_verification_code after B starts.
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptA: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      const cbA = handleOAuthCallback(
        `https://github.com/?referrer=leetsync&code=code-A&state=${attemptA.state}`,
        attemptA.tabId,
        { redirectUri: REDIRECT_URI },
      );
      await waitFor(() => expect(resolveTokenA).toBeDefined());

      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptB: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];

      resolveTokenA({
        ok: true,
        status: 200,
        json: async () => ({ error: 'bad_verification_code' }),
      });
      expect(await cbA).toBe('ignored');
      expect(await getOAuthError()).toBeNull();
      expect(env.session.getStore()[PENDING_AUTH_KEY]?.attemptId).toBe(attemptB.attemptId);

      // Subcase 2b: A2 starts exchanging, B2 starts and fails, then A2 finishes successfully — must NOT clear B2's error!
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptA2: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      const cbA2 = handleOAuthCallback(
        `https://github.com/?referrer=leetsync&code=code-A2&state=${attemptA2.state}`,
        attemptA2.tabId,
        { redirectUri: REDIRECT_URI },
      );
      await waitFor(() => expect(resolveTokenA2).toBeDefined());

      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptB2: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      const cbB2 = handleOAuthCallback(
        `https://github.com/?referrer=leetsync&code=code-B2&state=${attemptB2.state}`,
        attemptB2.tabId,
        { redirectUri: REDIRECT_URI },
      );
      await waitFor(() => expect(resolveTokenB).toBeDefined());

      resolveTokenB({
        ok: true,
        status: 200,
        json: async () => ({ error: 'access_denied' }),
      });
      expect(await cbB2).toBe('error');
      const errBeforeLateA2 = env.session.getStore()[AUTH_ERROR_KEY];
      expect(errBeforeLateA2).toBeTruthy();

      resolveTokenA2({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'token-A2' }),
      });
      expect(await cbA2).toBe('ignored');
      expect(env.session.getStore()[AUTH_ERROR_KEY]).toEqual(errBeforeLateA2);
      expect(env.sync.getStore().github_leetsync_token).toBeUndefined();
    } finally {
      (global as any).fetch = origFetch;
    }
  });

  it('preserves newer pending state when a slower concurrent startGithubOAuth finishes late', async () => {
    const env = setupChromeEnv();
    const createResolvers: Array<(tab: any) => void> = [];
    env.chromeMock.tabs.create.mockImplementation((_opts: any, cb: (tab: any) => void) => {
      createResolvers.push(cb);
    });
    env.chromeMock.tabs.remove = jest.fn((_tabId: number, cb?: () => void) => cb?.());

    const startA = startGithubOAuth('cid', REDIRECT_URI);
    await waitFor(() => expect(createResolvers.length).toBe(1));

    const startB = startGithubOAuth('cid', REDIRECT_URI);
    await waitFor(() => expect(createResolvers.length).toBe(2));

    // Attempt B's tab creation completes FIRST.
    createResolvers[1]({ id: 200, url: 'about:blank' });
    expect(await startB).toEqual({ ok: true });
    const pendingB: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
    expect(pendingB.tabId).toBe(200);

    // Attempt A's slow tab creation completes LATER.
    createResolvers[0]({ id: 100, url: 'about:blank' });
    await startA;

    expect(env.session.getStore()[PENDING_AUTH_KEY]).toEqual(pendingB);
    expect(env.chromeMock.tabs.update).not.toHaveBeenCalledWith(100, expect.anything(), expect.anything());
    expect(env.chromeMock.tabs.remove).toHaveBeenCalledWith(100, expect.any(Function));
  });

  it('ignores late results after timeout or abort and allows retries after an expired exchange', async () => {
    const env = setupChromeEnv({
      github_leetsync_token: 'kept-token',
      github_username: 'kept-user',
      github_leetsync_repo: 'kept-repo',
    });
    const origFetch = (global as any).fetch;
    let resolveHungA!: (v: any) => void;
    let rejectHungB!: (e: any) => void;
    (global as any).fetch = jest.fn((_url: string, init: any) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      if (body.code === 'hung-success') return new Promise((r) => (resolveHungA = r));
      if (body.code === 'hung-failure') return new Promise((_r, rej) => (rejectHungB = rej));
      if (body.code === 'retry-ok') {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ access_token: 'tok-ok' }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ id: 9, login: 'retry-user', url: '' }) });
    });

    try {
      // Timed-out request that ignores AbortSignal and resolves late with valid token.
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptA: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      expect(
        await handleOAuthCallback(
          `https://github.com/?referrer=leetsync&code=hung-success&state=${attemptA.state}`,
          attemptA.tabId,
          { redirectUri: REDIRECT_URI, timeoutMs: 25 },
        ),
      ).toBe('error');
      expect(await getOAuthError()).toBe('GitHub sign-in timed out. Please try again.');
      expect(env.session.getStore()[PENDING_AUTH_KEY]).toBeNull();

      resolveHungA({ ok: true, status: 200, json: async () => ({ access_token: 'late-token' }) });
      await new Promise((r) => setTimeout(r, 15));
      expect(env.sync.getStore().github_leetsync_token).toBe('kept-token');

      // Timed-out request that ignores AbortSignal and rejects late after B started.
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptB: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      expect(
        await handleOAuthCallback(
          `https://github.com/?referrer=leetsync&code=hung-failure&state=${attemptB.state}`,
          attemptB.tabId,
          { redirectUri: REDIRECT_URI, timeoutMs: 25 },
        ),
      ).toBe('error');
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptC: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      expect(await getOAuthError()).toBeNull();

      rejectHungB(new TypeError('late failure'));
      await new Promise((r) => setTimeout(r, 15));
      expect(env.session.getStore()[PENDING_AUTH_KEY]?.attemptId).toBe(attemptC.attemptId);
      expect(await getOAuthError()).toBeNull();

      // Interrupted/expired 'exchanging' state after restart does not block fresh retry.
      resetOAuthCoordinatorForTests();
      env.session.area.set({
        [PENDING_AUTH_KEY]: makePending({
          attemptId: 'stale-interrupted',
          status: 'exchanging',
          createdAt: Date.now() - OAUTH_STATE_TTL_MS - 10_000,
        }),
      });
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const retryAttempt: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      expect(
        await handleOAuthCallback(
          `https://github.com/?referrer=leetsync&code=retry-ok&state=${retryAttempt.state}`,
          retryAttempt.tabId,
          { redirectUri: REDIRECT_URI },
        ),
      ).toBe('success');
      expect(env.sync.getStore()).toMatchObject({
        github_leetsync_token: 'tok-ok',
        github_username: 'retry-user',
        github_leetsync_repo: null,
        github_leetsync_subdirectory: null,
      });
    } finally {
      (global as any).fetch = origFetch;
    }
  });

  it('prevents an older updateTabUrl failure from clearing newer pending state or overwriting newer errors', async () => {
    const env = setupChromeEnv();
    const updateResolvers: Array<() => void> = [];
    env.chromeMock.tabs.update.mockImplementation((_tabId: number, _opts: any, cb?: (tab: any) => void) => {
      updateResolvers.push(() => cb?.({}));
    });

    const startA = startGithubOAuth('cid', REDIRECT_URI);
    await waitFor(() => expect(updateResolvers.length).toBe(1));

    const startB = startGithubOAuth('cid', REDIRECT_URI);
    await waitFor(() => expect(updateResolvers.length).toBe(2));
    updateResolvers[1]();
    expect(await startB).toEqual({ ok: true });
    const pendingB: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];

    // Now A's tabs.update fails via runtime.lastError.
    env.chromeMock.runtime.lastError = { message: 'tab closed' };
    updateResolvers[0]();
    env.chromeMock.runtime.lastError = undefined;
    await startA;

    expect(env.session.getStore()[PENDING_AUTH_KEY]).toEqual(pendingB);
    expect(await getOAuthError()).toBeNull();
  });

  it('persists only the newer attempt credentials when overlapping callbacks resolve out of order', async () => {
    const env = setupChromeEnv({
      github_username: 'old-user',
      github_leetsync_repo: 'old-repo',
      leetcode_session: 'lc-session',
    });
    const origFetch = (global as any).fetch;
    let resolveTokenA!: (v: any) => void;
    let resolveTokenB!: (v: any) => void;
    (global as any).fetch = jest.fn((url: string, init: any) => {
      if (url.includes('access_token')) {
        const body = JSON.parse(init.body);
        if (body.code === 'code-A') return new Promise((r) => (resolveTokenA = r));
        if (body.code === 'code-B') return new Promise((r) => (resolveTokenB = r));
      }
      if (url.endsWith('/user')) {
        const login = init.headers.Authorization.includes('tok-B') ? 'user-B' : 'user-A';
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ id: 1, login, url: '' }) });
      }
      return Promise.reject(new Error('unexpected fetch'));
    });

    try {
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptA: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      const cbA = handleOAuthCallback(
        `https://github.com/?referrer=leetsync&code=code-A&state=${attemptA.state}`,
        attemptA.tabId,
        { redirectUri: REDIRECT_URI },
      );
      await waitFor(() => expect(resolveTokenA).toBeDefined());

      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptB: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      const cbB = handleOAuthCallback(
        `https://github.com/?referrer=leetsync&code=code-B&state=${attemptB.state}`,
        attemptB.tabId,
        { redirectUri: REDIRECT_URI },
      );
      await waitFor(() => expect(resolveTokenB).toBeDefined());

      resolveTokenB({ ok: true, status: 200, json: async () => ({ access_token: 'tok-B' }) });
      expect(await cbB).toBe('success');

      resolveTokenA({ ok: true, status: 200, json: async () => ({ access_token: 'tok-A' }) });
      expect(await cbA).toBe('ignored');

      expect(env.sync.getStore()).toEqual({
        github_leetsync_token: 'tok-B',
        github_username: 'user-B',
        github_leetsync_repo: null,
        github_leetsync_subdirectory: null,
        leetcode_session: 'lc-session',
      });
    } finally {
      (global as any).fetch = origFetch;
    }
  });

  it('prevents credential persistence when superseded during the persistVerifiedCredentials storage read', async () => {
    const env = setupChromeEnv({
      github_leetsync_token: 'existing-token',
      github_username: 'existing-user',
      github_leetsync_repo: 'existing-repo',
      leetcode_session: 'lc-session',
    });
    const origFetch = (global as any).fetch;
    (global as any).fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'token-A' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ id: 1, login: 'account-A', url: '' }),
      });

    try {
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptA: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];

      let releasePersistRead!: () => void;
      const origSyncGet = env.sync.area.get.getMockImplementation();
      env.sync.area.get.mockImplementation((keys: any, cb?: (res: Record<string, any>) => void) => {
        if (Array.isArray(keys) && keys.length === 3 && keys.includes('github_username')) {
          releasePersistRead = () => {
            cb?.({
              github_username: env.sync.getStore().github_username,
              github_leetsync_repo: env.sync.getStore().github_leetsync_repo,
              github_leetsync_subdirectory: env.sync.getStore().github_leetsync_subdirectory,
            });
          };
          return undefined;
        }
        if (origSyncGet) return origSyncGet(keys, cb);
        cb?.(env.sync.getStore());
        return undefined;
      });

      const cbA = handleOAuthCallback(
        `https://github.com/?referrer=leetsync&code=code-A&state=${attemptA.state}`,
        attemptA.tabId,
        { redirectUri: REDIRECT_URI },
      );
      await waitFor(() => expect(releasePersistRead).toBeDefined());

      // Start attempt B while A is paused on persistVerifiedCredentials' sync.get read (must not deadlock).
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });

      releasePersistRead();
      expect(await cbA).toBe('ignored');
      expect(env.sync.area.set).not.toHaveBeenCalled();
      expect(env.sync.getStore()).toEqual({
        github_leetsync_token: 'existing-token',
        github_username: 'existing-user',
        github_leetsync_repo: 'existing-repo',
        leetcode_session: 'lc-session',
      });
      const currentPending: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      expect(currentPending).toBeDefined();
      expect(currentPending.attemptId).not.toBe(attemptA.attemptId);
      expect(currentPending.status).toBe('pending');
    } finally {
      (global as any).fetch = origFetch;
    }
  });

  it('skips session cleanup when a newer attempt starts after sync.set has already been initiated', async () => {
    const env = setupChromeEnv({ leetcode_session: 'lc-session' });
    const origFetch = (global as any).fetch;
    (global as any).fetch = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ access_token: 'token-A' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ id: 1, login: 'account-A', url: '' }) });

    try {
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptA: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];

      let finishSyncSet!: () => void;
      const origSyncSet = env.sync.area.set.getMockImplementation();
      env.sync.area.set.mockImplementationOnce((items: Record<string, any>, cb?: () => void) => {
        finishSyncSet = () => {
          origSyncSet?.(items, cb);
        };
        return undefined;
      });

      const cbA = handleOAuthCallback(
        `https://github.com/?referrer=leetsync&code=code-A&state=${attemptA.state}`,
        attemptA.tabId,
        { redirectUri: REDIRECT_URI },
      );
      await waitFor(() => expect(finishSyncSet).toBeDefined());

      // B starts after A already handed sync.set to Chrome.
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptB: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];

      finishSyncSet();
      expect(await cbA).toBe('ignored');
      expect(env.session.getStore()[PENDING_AUTH_KEY]).toEqual(attemptB);
    } finally {
      (global as any).fetch = origFetch;
    }
  });

  it('does not let an earlier callback capture ownership while a newer attempt is awaiting tab creation', async () => {
    const env = setupChromeEnv({ leetcode_session: 'lc-session' });
    const origFetch = (global as any).fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'token-A' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ id: 1, login: 'account-A', url: '' }),
      });
    (global as any).fetch = fetchMock;

    try {
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attemptA: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];

      // Start B, but pause B's tab creation before B persists PENDING_AUTH_KEY.
      let releaseTabB!: (tab: any) => void;
      env.chromeMock.tabs.create.mockImplementationOnce((_opts: any, cb: (tab: any) => void) => {
        releaseTabB = cb;
      });
      const startB = startGithubOAuth('cid', REDIRECT_URI);
      await waitFor(() => expect(releaseTabB).toBeDefined());

      // Deliver A's callback while session storage still holds attempt A.
      const resA = await handleOAuthCallback(
        `https://github.com/?referrer=leetsync&code=code-A&state=${attemptA.state}`,
        attemptA.tabId,
        { redirectUri: REDIRECT_URI },
      );

      expect(resA).toBe('ignored');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(env.sync.getStore().github_leetsync_token).toBeUndefined();

      // Finish B's tab creation and verify B owns pending state cleanly.
      releaseTabB({ id: 202, url: 'about:blank' });
      expect(await startB).toEqual({ ok: true });
      const attemptB: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      expect(attemptB.attemptId).not.toBe(attemptA.attemptId);
      expect(attemptB.tabId).toBe(202);
      expect(attemptB.status).toBe('pending');
    } finally {
      (global as any).fetch = origFetch;
    }
  });

  it('does not publish a stale access_denied error when superseded during pending-state read', async () => {
    const env = setupChromeEnv();
    expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
    const attemptA: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];

    let releaseReadA!: () => void;
    env.session.area.get.mockImplementationOnce((_keys: any, cb?: (res: Record<string, any>) => void) => {
      releaseReadA = () => cb?.({ [PENDING_AUTH_KEY]: attemptA });
      return undefined;
    });

    const cbA = handleOAuthCallback(
      `https://github.com/?referrer=leetsync&error=access_denied&state=${attemptA.state}`,
      attemptA.tabId,
      { redirectUri: REDIRECT_URI },
    );
    await waitFor(() => expect(releaseReadA).toBeDefined());

    // Start B while A's pending-state read is paused (must not deadlock).
    expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });

    releaseReadA();
    expect(await cbA).toBe('ignored');
    expect(await getOAuthError()).toBeNull();
    const attemptB: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
    expect(attemptB).toBeDefined();
    expect(attemptB.attemptId).not.toBe(attemptA.attemptId);
    expect(attemptB.status).toBe('pending');
  });

  it('publishes an error, clears pending state, and allows retries when locking exchanging state fails', async () => {
    const origFetch = (global as any).fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ access_token: 'tok-ok' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ id: 1, login: 'octocat', url: '' }) });
    (global as any).fetch = fetchMock;

    try {
      // Subcase 1a: transient sessionSet failure on exchanging transition clears pending & publishes visible error.
      const env1 = setupChromeEnv();
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attempt1: PendingOAuthAttempt = env1.session.getStore()[PENDING_AUTH_KEY];
      env1.session.area.set.mockImplementationOnce((_items: Record<string, any>, cb?: () => void) => {
        env1.chromeMock.runtime.lastError = { message: 'session quota error' };
        cb?.();
        env1.chromeMock.runtime.lastError = undefined;
        return undefined;
      });

      const res1 = await handleOAuthCallback(
        `https://github.com/?referrer=leetsync&code=code-1&state=${attempt1.state}`,
        attempt1.tabId,
        { redirectUri: REDIRECT_URI },
      );
      expect(res1).toBe('error');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(env1.session.getStore()[PENDING_AUTH_KEY]).toBeNull();
      expect(await getOAuthError()).toBe('Could not save GitHub credentials. Please try again.');

      // Subcase 1b: if both lock and cleanup session writes fail (leaving pending in storage),
      // the attempt is not permanently wedged in claimedAttemptIds once storage recovers.
      const env2 = setupChromeEnv();
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attempt2: PendingOAuthAttempt = env2.session.getStore()[PENDING_AUTH_KEY];
      const failOnce = (_arg: any, cb?: () => void) => {
        env2.chromeMock.runtime.lastError = { message: 'session down' };
        cb?.();
        env2.chromeMock.runtime.lastError = undefined;
        return undefined;
      };
      env2.session.area.set.mockImplementationOnce(failOnce).mockImplementationOnce(failOnce);
      env2.session.area.remove.mockImplementationOnce(failOnce);

      expect(
        await handleOAuthCallback(
          `https://github.com/?referrer=leetsync&code=code-2&state=${attempt2.state}`,
          attempt2.tabId,
          { redirectUri: REDIRECT_URI },
        ),
      ).toBe('error');
      expect(env2.session.getStore()[PENDING_AUTH_KEY]?.status).toBe('pending');

      // Storage recovers: subsequent callback for the still-pending attempt is NOT ignored.
      expect(
        await handleOAuthCallback(
          `https://github.com/?referrer=leetsync&code=code-2&state=${attempt2.state}`,
          attempt2.tabId,
          { redirectUri: REDIRECT_URI },
        ),
      ).toBe('success');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Subcase 1c: B supersedes A while A's exchanging sessionSet fails -> returns 'ignored', no stale error.
      const env3 = setupChromeEnv();
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attempt3A: PendingOAuthAttempt = env3.session.getStore()[PENDING_AUTH_KEY];
      let failLockA!: () => void;
      env3.session.area.set.mockImplementationOnce((_items: Record<string, any>, cb?: () => void) => {
        failLockA = () => {
          env3.chromeMock.runtime.lastError = { message: 'session fail' };
          cb?.();
          env3.chromeMock.runtime.lastError = undefined;
        };
        return undefined;
      });
      const cb3A = handleOAuthCallback(
        `https://github.com/?referrer=leetsync&code=code-3&state=${attempt3A.state}`,
        attempt3A.tabId,
        { redirectUri: REDIRECT_URI },
      );
      await waitFor(() => expect(failLockA).toBeDefined());

      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const attempt3B: PendingOAuthAttempt = env3.session.getStore()[PENDING_AUTH_KEY];
      failLockA();
      expect(await cb3A).toBe('ignored');
      expect(await getOAuthError()).toBeNull();
      expect(env3.session.getStore()[PENDING_AUTH_KEY]).toEqual(attempt3B);
    } finally {
      (global as any).fetch = origFetch;
    }
  });

  it('returns ok: false and closes its tab when startGithubOAuth is superseded during updateTabUrl', async () => {
    const env = setupChromeEnv();
    const updateResolvers: Array<() => void> = [];
    env.chromeMock.tabs.update.mockImplementation((_tabId: number, _opts: any, cb?: (tab: any) => void) => {
      updateResolvers.push(() => cb?.({}));
    });

    const startA = startGithubOAuth('cid', REDIRECT_URI);
    await waitFor(() => expect(updateResolvers.length).toBe(1));
    const tabIdA = env.session.getStore()[PENDING_AUTH_KEY].tabId;

    const startB = startGithubOAuth('cid', REDIRECT_URI);
    await waitFor(() => expect(updateResolvers.length).toBe(2));
    const attemptB: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];

    updateResolvers[1]();
    expect(await startB).toEqual({ ok: true });

    // A's updateTabUrl succeeds AFTER B already superseded A.
    updateResolvers[0]();
    expect(await startA).toEqual({
      ok: false,
      message: 'GitHub sign-in was replaced by a newer attempt.',
    });
    expect(env.chromeMock.tabs.remove).toHaveBeenCalledWith(tabIdA, expect.any(Function));
    expect(env.session.getStore()[PENDING_AUTH_KEY]).toEqual(attemptB);
  });

  it('closes the newly opened blank tab when sessionSet or updateTabUrl fails during initiation', async () => {
    // Subcase 3a: sessionSet fails after createTab('about:blank').
    const env1 = setupChromeEnv();
    env1.session.area.set.mockImplementationOnce((_items: Record<string, any>, cb?: () => void) => {
      env1.chromeMock.runtime.lastError = { message: 'session set failed' };
      cb?.();
      env1.chromeMock.runtime.lastError = undefined;
      return undefined;
    });
    const res1 = await startGithubOAuth('cid', REDIRECT_URI);
    expect(res1).toEqual({
      ok: false,
      message: 'Could not start GitHub authentication. Please try again.',
    });
    expect(env1.chromeMock.tabs.remove).toHaveBeenCalledWith(10, expect.any(Function));
    expect(env1.chromeMock.tabs.update).not.toHaveBeenCalled();

    // Subcase 3b: updateTabUrl fails after createTab + sessionSet.
    const env2 = setupChromeEnv();
    env2.chromeMock.tabs.update.mockImplementationOnce((_tabId: number, _opts: any, cb?: (tab: any) => void) => {
      env2.chromeMock.runtime.lastError = { message: 'navigation failed' };
      cb?.({});
      env2.chromeMock.runtime.lastError = undefined;
    });
    const res2 = await startGithubOAuth('cid', REDIRECT_URI);
    expect(res2).toEqual({
      ok: false,
      message: 'Could not start GitHub authentication. Please try again.',
    });
    expect(env2.chromeMock.tabs.remove).toHaveBeenCalledWith(10, expect.any(Function));
    expect(await getOAuthError()).toBe(
      'Could not start GitHub authentication. Please try again.',
    );
  });

  it('routes to the repository selection step when switching accounts clears github_leetsync_repo', async () => {
    setupChromeEnv({
      github_leetsync_token: 'token-b',
      github_username: 'account-B',
      github_leetsync_repo: null,
      leetcode_session: 'lc-session',
    });

    render(
      React.createElement(
        MemoryRouter,
        { future: { v7_startTransition: true, v7_relativeSplatPath: true } },
        React.createElement(PopupPage),
      ),
    );

    expect(await screen.findByText('Link a Repository')).toBeInTheDocument();
  });

  it('does not call /user and preserves existing credentials when token exchange returns an OAuth error', async () => {
    const env = setupChromeEnv({
      github_leetsync_token: 'existing-token',
      github_username: 'existing-user',
      github_leetsync_repo: 'existing-repo',
      leetcode_session: 'lc-session',
    });
    const origFetch = (global as any).fetch;
    const fetchMock = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ error: 'incorrect_client_credentials' }),
    });
    (global as any).fetch = fetchMock;

    try {
      expect(await startGithubOAuth('cid', REDIRECT_URI)).toEqual({ ok: true });
      const pending: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      expect(
        await handleOAuthCallback(
          `https://github.com/?referrer=leetsync&code=code-1&state=${pending.state}`,
          pending.tabId,
          { redirectUri: REDIRECT_URI },
        ),
      ).toBe('error');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(env.sync.area.set).not.toHaveBeenCalled();
      expect(env.sync.getStore()).toEqual({
        github_leetsync_token: 'existing-token',
        github_username: 'existing-user',
        github_leetsync_repo: 'existing-repo',
        leetcode_session: 'lc-session',
      });
      expect(await getOAuthError()).toBe(
        'GitHub OAuth configuration error. Please contact the extension maintainer.',
      );
    } finally {
      (global as any).fetch = origFetch;
    }
  });
});

describe('Manifest permissions and background service worker wiring', () => {
  beforeAll(() => {
    ensureWebCrypto();
  });

  afterEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
  });

  it('declares minimal GitHub host permissions and removes obsolete authorize-github content script', () => {
    const manifestPath = path.resolve(__dirname, '../../public/manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(manifest.permissions).toContain('webRequest');
    expect(manifest.host_permissions).toContain('https://leetcode.com/*');
    expect(manifest.host_permissions).toContain('https://github.com/*');
    expect(manifest.host_permissions).not.toContain('<all_urls>');
    expect(manifest.host_permissions).not.toContain('https://*/*');
    const scriptFiles = manifest.content_scripts.flatMap((cs: any) => cs.js);
    expect(scriptFiles).not.toContain('static/scripts/authorize-github.js');
    expect(scriptFiles).toContain('static/scripts/leetcode.js');
  });

  it('registers top-level webRequest listener, logs only storage keys, and handles start-github-oauth', async () => {
    const env = setupChromeEnv({ leetcode_session: 'super-secret-lc-session' });
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    jest.isolateModules(() => {
      require('../background');
    });

    expect(env.webRequestListeners.length).toBe(1);
    expect(env.webRequestListeners[0].filter).toEqual({
      urls: ['https://github.com/*'],
      types: ['main_frame'],
    });

    // Storage change listener must never print values.
    const changeCb = (env.chromeMock.storage.sync.onChanged.addListener as jest.Mock).mock.calls[0][0];
    changeCb({ github_leetsync_token: { newValue: 'gho_secret_should_not_log' } });
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain('gho_secret_should_not_log');
    expect(JSON.stringify(logSpy.mock.calls)).toContain('github_leetsync_token');

    // Message handler handles start-github-oauth asynchronously and returns true.
    const sendResponse = jest.fn();
    const isAsync = env.messageListeners[0]({ type: 'start-github-oauth' }, {}, sendResponse);
    expect(isAsync).toBe(true);
    await waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ ok: true }));

    // Existing set-fire-icon path still responds synchronously.
    const fireResp = jest.fn();
    env.messageListeners[0]({ type: 'set-fire-icon' }, {}, fireResp);
    expect(fireResp).toHaveBeenCalledWith({ status: 'OK' });

    // Triggering webRequest listener with unrelated /feed ignores it; valid callback exchanges once.
    const origFetch = (global as any).fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'gho_bg_dummy_tok' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ id: 7, login: 'octocat', url: 'https://api.github.com/users/octocat' }),
      });
    (global as any).fetch = fetchMock;
    try {
      const pending: PendingOAuthAttempt = env.session.getStore()[PENDING_AUTH_KEY];
      env.webRequestListeners[0].fn({ url: 'https://github.com/feed', tabId: pending.tabId });
      expect(fetchMock).not.toHaveBeenCalled();

      env.webRequestListeners[0].fn({
        url: `https://github.com/?referrer=leetsync&code=bg_dummy_code&state=${pending.state}&iss=${encodeURIComponent(GITHUB_OAUTH_ISSUER)}`,
        tabId: pending.tabId,
      });
      await waitFor(() =>
        expect(env.sync.getStore()).toMatchObject({
          github_leetsync_token: 'gho_bg_dummy_tok',
          github_username: 'octocat',
          leetcode_session: 'super-secret-lc-session',
        }),
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      (global as any).fetch = origFetch;
    }
  });
});

describe('Onboarding UI partial state and error recovery', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('does not skip GitHub auth when only token exists without username, and displays sanitized error', async () => {
    setupChromeEnv(
      { github_leetsync_token: 'partial-token-only', leetcode_session: 'lc' },
      { [AUTH_ERROR_KEY]: { attemptId: 'err-1', message: 'GitHub authorization was denied. Please try again to finish setup.' } },
    );

    render(
      React.createElement(
        MemoryRouter,
        { future: { v7_startTransition: true, v7_relativeSplatPath: true } },
        React.createElement(PopupPage),
      ),
    );

    expect(await screen.findByText('Authorize with GitHub')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'GitHub authorization was denied. Please try again to finish setup.',
    );
  });

  it('routes existing users with all valid credentials directly to Dashboard', async () => {
    setupChromeEnv({
      github_leetsync_token: 'valid-token',
      github_username: 'octocat',
      github_leetsync_repo: 'leetcode-repo',
      leetcode_session: 'lc-session',
    });

    render(
      React.createElement(
        MemoryRouter,
        { future: { v7_startTransition: true, v7_relativeSplatPath: true } },
        React.createElement(PopupPage),
      ),
    );

    expect(await screen.findByText('MockDashboard')).toBeInTheDocument();
  });

  it('starts OAuth via background message and displays error if initiation fails', async () => {
    const env = setupChromeEnv();
    env.chromeMock.runtime.sendMessage.mockImplementation((_msg: any, cb?: (r: any) => void) => {
      cb?.({ ok: false, message: 'Could not start GitHub authentication. Please try again.' });
    });
    const nextStep = jest.fn();

    render(React.createElement(AuthorizeWithGithub, { nextStep }));

    fireEvent.click(screen.getByRole('button', { name: /login with github/i }));
    expect(env.chromeMock.runtime.sendMessage).toHaveBeenCalledWith(
      { type: 'start-github-oauth' },
      expect.any(Function),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not start GitHub authentication. Please try again.',
    );
    expect(nextStep).not.toHaveBeenCalled();
  });
});
