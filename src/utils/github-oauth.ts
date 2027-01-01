import { GITHUB_CLIENT_ID, GITHUB_REDIRECT_URI } from '../constants';
import GithubHandler from '../handlers/GithubHandler';

export const GITHUB_OAUTH_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
export const GITHUB_OAUTH_ISSUER = 'https://github.com/login/oauth';
export const PENDING_AUTH_KEY = 'github_oauth_pending';
export const AUTH_ERROR_KEY = 'github_oauth_error';
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const OAUTH_FETCH_TIMEOUT_MS = 15_000;

export interface PendingOAuthAttempt {
  attemptId: string;
  state: string;
  codeVerifier: string;
  tabId: number;
  createdAt: number;
  status: 'pending' | 'exchanging';
  exchangingAt?: number;
}

export interface OAuthErrorRecord {
  attemptId: string;
  message: string;
}

export type CallbackValidationResult =
  | { kind: 'ignore' }
  | { kind: 'ok'; code: string; codeVerifier: string; attemptId: string }
  | { kind: 'error'; error: string; message: string; attemptId: string };

type OAuthGithubClient = Pick<
  GithubHandler,
  'fetchAccessToken' | 'fetchGithubUser' | 'persistVerifiedCredentials'
>;

type StorageWithSession = typeof chrome.storage & {
  session?: chrome.storage.StorageArea;
};

const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  access_denied: 'GitHub authorization was denied. Please try again to finish setup.',
  incorrect_client_credentials:
    'GitHub OAuth configuration error. Please contact the extension maintainer.',
  redirect_uri_mismatch:
    'GitHub OAuth redirect configuration mismatch. Please contact the extension maintainer.',
  bad_verification_code:
    'The GitHub authorization code expired or was already used. Please try again.',
  expired_state: 'The GitHub sign-in attempt expired. Please try again.',
  missing_code: 'GitHub did not return an authorization code. Please try again.',
  timeout: 'GitHub sign-in timed out. Please try again.',
  network_error: 'Could not reach GitHub to complete sign-in. Check your connection and try again.',
  invalid_response: 'GitHub returned an unexpected response during sign-in. Please try again.',
  missing_access_token: 'GitHub did not return an access token. Please try again.',
  user_verification_failed: 'Signed in to GitHub, but could not verify your account. Please try again.',
  storage_error: 'Could not save GitHub credentials. Please try again.',
};

function callChrome<T>(executor: (done: (value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    executor((value) => {
      const err = chrome.runtime?.lastError;
      if (err) {
        reject(new Error(err.message));
        return;
      }
      resolve(value);
    });
  });
}

function getSessionArea(): chrome.storage.StorageArea {
  const area = (chrome.storage as StorageWithSession | undefined)?.session;
  if (!area) {
    throw new Error('chrome.storage.session is unavailable in this browser.');
  }
  return area;
}

const sessionGet = <T = Record<string, any>>(keys: string[]) =>
  callChrome<T>((done) => getSessionArea().get(keys, (res) => done((res ?? {}) as T)));
const sessionSet = (items: Record<string, unknown>) =>
  callChrome<void>((done) => getSessionArea().set(items, () => done()));
const sessionRemove = (keys: string[]) =>
  callChrome<void>((done) => getSessionArea().remove(keys, () => done()));

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function generateRandomBase64Url(byteLength: number = 32): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function computeCodeChallenge(codeVerifier: string): Promise<string> {
  const encoded = new TextEncoder().encode(codeVerifier);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  return toBase64Url(new Uint8Array(digest));
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function parseExpectedCallback(
  redirectUri: string,
): { origin: string; pathname: string; referrer: string | null } | null {
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return {
      origin: parsed.origin,
      pathname: parsed.pathname,
      referrer: parsed.searchParams.get('referrer'),
    };
  } catch {
    return null;
  }
}

export function getCallbackUrlPattern(redirectUri: string = GITHUB_REDIRECT_URI): string {
  const expected = parseExpectedCallback(redirectUri);
  return expected ? `${expected.origin}/*` : 'https://github.com/*';
}

export function isCandidateCallbackUrl(
  urlString: string,
  redirectUri: string = GITHUB_REDIRECT_URI,
): boolean {
  const expected = parseExpectedCallback(redirectUri);
  if (!expected) return false;
  try {
    const parsed = new URL(urlString);
    if (parsed.origin !== expected.origin || parsed.pathname !== expected.pathname) {
      return false;
    }
    return parsed.searchParams.has('code') || parsed.searchParams.has('error');
  } catch {
    return false;
  }
}

export function buildAuthorizationUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(GITHUB_OAUTH_AUTHORIZE_URL);
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('scope', 'repo');
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export function sanitizeOAuthError(errorCode: string): string {
  return OAUTH_ERROR_MESSAGES[errorCode] ?? 'GitHub authentication failed. Please try again.';
}

export function parseOAuthErrorRecord(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const msg = (value as Partial<OAuthErrorRecord>).message;
  return typeof msg === 'string' && msg.length > 0 ? msg : null;
}

export function validateOAuthCallback(
  urlString: string,
  tabId: number,
  pending: PendingOAuthAttempt | null | undefined,
  redirectUri: string = GITHUB_REDIRECT_URI,
  now: number = Date.now(),
): CallbackValidationResult {
  if (!pending || pending.status !== 'pending') {
    return { kind: 'ignore' };
  }
  if (typeof tabId !== 'number' || tabId < 0 || tabId !== pending.tabId) {
    return { kind: 'ignore' };
  }

  const expected = parseExpectedCallback(redirectUri);
  if (!expected) {
    return { kind: 'ignore' };
  }

  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return { kind: 'ignore' };
  }

  if (parsed.origin !== expected.origin || parsed.pathname !== expected.pathname) {
    return { kind: 'ignore' };
  }

  if (expected.referrer !== null && parsed.searchParams.get('referrer') !== expected.referrer) {
    return { kind: 'ignore' };
  }

  const hasCode = parsed.searchParams.has('code');
  const hasError = parsed.searchParams.has('error');
  if (!hasCode && !hasError) {
    return { kind: 'ignore' };
  }

  // RFC 9207 issuer validation when provided by GitHub.
  if (parsed.searchParams.has('iss') && parsed.searchParams.get('iss') !== GITHUB_OAUTH_ISSUER) {
    return { kind: 'ignore' };
  }

  const state = parsed.searchParams.get('state');
  if (!state || !timingSafeEqual(state, pending.state)) {
    return { kind: 'ignore' };
  }

  if (now - pending.createdAt > OAUTH_STATE_TTL_MS || now < pending.createdAt) {
    return {
      kind: 'error',
      error: 'expired_state',
      message: sanitizeOAuthError('expired_state'),
      attemptId: pending.attemptId,
    };
  }

  if (hasError) {
    const rawError = parsed.searchParams.get('error') ?? '';
    const errorCode = /^[a-z0-9_]{1,40}$/i.test(rawError) ? rawError : 'oauth_error';
    return {
      kind: 'error',
      error: errorCode,
      message: sanitizeOAuthError(errorCode),
      attemptId: pending.attemptId,
    };
  }

  const code = parsed.searchParams.get('code')?.trim() ?? '';
  if (!code) {
    return {
      kind: 'error',
      error: 'missing_code',
      message: sanitizeOAuthError('missing_code'),
      attemptId: pending.attemptId,
    };
  }

  return {
    kind: 'ok',
    code,
    codeVerifier: pending.codeVerifier,
    attemptId: pending.attemptId,
  };
}

function createTab(url: string): Promise<chrome.tabs.Tab> {
  return callChrome<chrome.tabs.Tab>((done) =>
    chrome.tabs.create({ url, active: true }, (tab) => done(tab)),
  ).then((tab) => {
    if (!tab || typeof tab.id !== 'number') {
      throw new Error('Failed to create authorization tab.');
    }
    return tab;
  });
}

function updateTabUrl(tabId: number, url: string): Promise<void> {
  return callChrome<void>((done) => chrome.tabs.update(tabId, { url }, () => done()));
}

function closeTabQuietly(tabId: number): void {
  try {
    chrome.tabs.remove?.(tabId, () => {
      void chrome.runtime?.lastError;
    });
  } catch {
    // Non-fatal cleanup
  }
}

export async function getOAuthError(): Promise<string | null> {
  try {
    const result = await sessionGet<Record<string, unknown>>([AUTH_ERROR_KEY]);
    return parseOAuthErrorRecord(result[AUTH_ERROR_KEY]);
  } catch {
    return null;
  }
}

// Concurrency & commit-boundary model (single MV3 background service worker):
// - `activeAttemptId` is bound to the actual attempt identity (set synchronously on start,
//   or adopted from validated session storage after a service-worker restart).
// - Ownership (`activeAttemptId === attemptId`) is revalidated after every async read and
//   immediately before initiating any persistent write (`sessionSet`, `sessionRemove`, or
//   `chrome.storage.sync.set` via `canCommit`).
// - Commit boundary: once `chrome.storage.sync.set` is invoked, Chrome cannot cancel an
//   in-flight storage write; if a newer attempt begins after invocation, that write completes
//   as the pre-supersession commit, and the superseded attempt still skips session cleanup.
let activeAttemptId: string | null = null;
const claimedAttemptIds = new Set<string>();
let activeAttemptAbort: { attemptId: string; controller: AbortController } | null = null;

function rememberClaimedAttempt(attemptId: string): void {
  claimedAttemptIds.add(attemptId);
  if (claimedAttemptIds.size > 64) {
    const oldest = claimedAttemptIds.values().next().value;
    if (oldest) claimedAttemptIds.delete(oldest);
  }
}

function abortActiveAttempt(): void {
  if (activeAttemptAbort) {
    activeAttemptAbort.controller.abort();
    activeAttemptAbort = null;
  }
}

async function publishAttemptError(
  attemptId: string,
  message: string,
): Promise<'published' | 'superseded' | 'failed'> {
  if (activeAttemptId !== attemptId) return 'superseded';
  try {
    await sessionSet({
      [PENDING_AUTH_KEY]: null,
      [AUTH_ERROR_KEY]: { attemptId, message } as OAuthErrorRecord,
    });
    return 'published';
  } catch {
    return 'failed';
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new Error('aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export async function startGithubOAuth(
  clientId: string = GITHUB_CLIENT_ID,
  redirectUri: string = GITHUB_REDIRECT_URI,
): Promise<{ ok: true } | { ok: false; message: string }> {
  // Claim ownership synchronously by attempt identity before any async work.
  const attemptId = generateRandomBase64Url(16);
  activeAttemptId = attemptId;
  abortActiveAttempt();

  if (!clientId || !parseExpectedCallback(redirectUri)) {
    const message = 'GitHub OAuth configuration is missing or invalid.';
    await publishAttemptError(attemptId, message);
    return { ok: false, message };
  }

  let createdTabId: number | null = null;
  try {
    const state = generateRandomBase64Url(32);
    const codeVerifier = generateRandomBase64Url(32);
    const codeChallenge = await computeCodeChallenge(codeVerifier);
    if (activeAttemptId !== attemptId) {
      return { ok: false, message: 'GitHub sign-in was replaced by a newer attempt.' };
    }

    const authUrl = buildAuthorizationUrl({
      clientId,
      redirectUri,
      state,
      codeChallenge,
    });

    // Open blank tab first so tabId is persisted before GitHub can redirect.
    const tab = await createTab('about:blank');
    createdTabId = tab.id!;

    if (activeAttemptId !== attemptId) {
      closeTabQuietly(createdTabId);
      return { ok: false, message: 'GitHub sign-in was replaced by a newer attempt.' };
    }

    const pending: PendingOAuthAttempt = {
      attemptId,
      state,
      codeVerifier,
      tabId: createdTabId,
      createdAt: Date.now(),
      status: 'pending',
    };

    // Atomically publish new pending attempt and clear any prior error.
    await sessionSet({ [PENDING_AUTH_KEY]: pending, [AUTH_ERROR_KEY]: null });

    if (activeAttemptId !== attemptId) {
      closeTabQuietly(createdTabId);
      return { ok: false, message: 'GitHub sign-in was replaced by a newer attempt.' };
    }

    await updateTabUrl(createdTabId, authUrl);
    if (activeAttemptId !== attemptId) {
      closeTabQuietly(createdTabId);
      return { ok: false, message: 'GitHub sign-in was replaced by a newer attempt.' };
    }
    return { ok: true };
  } catch {
    if (createdTabId !== null) {
      closeTabQuietly(createdTabId);
    }
    if (activeAttemptId !== attemptId) {
      return { ok: false, message: 'GitHub sign-in was replaced by a newer attempt.' };
    }
    const message = 'Could not start GitHub authentication. Please try again.';
    await publishAttemptError(attemptId, message);
    return { ok: false, message };
  }
}

export async function handleOAuthCallback(
  urlString: string,
  tabId: number,
  options?: {
    redirectUri?: string;
    githubFactory?: () => OAuthGithubClient;
    now?: number;
    timeoutMs?: number;
  },
): Promise<'ignored' | 'success' | 'error'> {
  const redirectUri = options?.redirectUri ?? GITHUB_REDIRECT_URI;
  const now = options?.now ?? Date.now();
  const timeoutMs = options?.timeoutMs ?? OAUTH_FETCH_TIMEOUT_MS;

  // Phase 1: read pending attempt, bind ownership to pending.attemptId, and claim once.
  let pending: PendingOAuthAttempt | undefined;
  try {
    const stored = await sessionGet<Record<string, PendingOAuthAttempt>>([PENDING_AUTH_KEY]);
    pending = stored[PENDING_AUTH_KEY];
  } catch {
    console.error('LeetSync OAuth: failed to read pending auth state.');
    return 'ignored';
  }

  if (!pending || (activeAttemptId !== null && activeAttemptId !== pending.attemptId)) {
    return 'ignored';
  }

  const validation = validateOAuthCallback(urlString, tabId, pending, redirectUri, now);
  if (validation.kind === 'ignore') {
    return 'ignored';
  }

  if (claimedAttemptIds.has(validation.attemptId)) {
    return 'ignored';
  }
  rememberClaimedAttempt(validation.attemptId);
  if (activeAttemptId === null) {
    activeAttemptId = validation.attemptId;
  }

  if (validation.kind === 'error') {
    if (activeAttemptId !== validation.attemptId) {
      return 'ignored';
    }
    await publishAttemptError(validation.attemptId, validation.message);
    console.error(`LeetSync OAuth: callback rejected (${validation.error}).`);
    return 'error';
  }

  try {
    if (activeAttemptId !== validation.attemptId) {
      return 'ignored';
    }
    await sessionSet({
      [PENDING_AUTH_KEY]: {
        ...pending,
        status: 'exchanging',
        exchangingAt: now,
      },
    });
  } catch {
    claimedAttemptIds.delete(validation.attemptId);
    if (activeAttemptId !== validation.attemptId) {
      return 'ignored';
    }
    const errStatus = await publishAttemptError(
      validation.attemptId,
      sanitizeOAuthError('storage_error'),
    );
    if (errStatus === 'superseded') {
      return 'ignored';
    }
    if (errStatus === 'failed' && activeAttemptId === validation.attemptId) {
      await sessionRemove([PENDING_AUTH_KEY]).catch(() => {});
    }
    console.error('LeetSync OAuth: failed to lock pending auth state.');
    return 'error';
  }

  if (activeAttemptId !== validation.attemptId) {
    return 'ignored';
  }

  // Phase 2: network token exchange and side-effect-free user verification.
  const controller = new AbortController();
  let timedOut = false;
  activeAttemptAbort = { attemptId: validation.attemptId, controller };
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const github = options?.githubFactory ? options.githubFactory() : new GithubHandler();
  let outcome:
    | { ok: true; accessToken: string; username: string }
    | { ok: false; error: string };

  try {
    const tokenResult = await raceWithAbort(
      github.fetchAccessToken(validation.code, validation.codeVerifier, controller.signal),
      controller.signal,
    );
    if (!tokenResult.ok) {
      outcome = { ok: false, error: tokenResult.error };
    } else {
      const userResult = await raceWithAbort(
        github.fetchGithubUser(tokenResult.accessToken, controller.signal),
        controller.signal,
      );
      if (!userResult.ok) {
        outcome = { ok: false, error: 'user_verification_failed' };
      } else {
        outcome = {
          ok: true,
          accessToken: tokenResult.accessToken,
          username: userResult.user.login,
        };
      }
    }
  } catch {
    outcome = { ok: false, error: timedOut ? 'timeout' : 'oauth_error' };
  } finally {
    clearTimeout(timer);
    if (activeAttemptAbort?.attemptId === validation.attemptId) {
      activeAttemptAbort = null;
    }
  }

  // Phase 3: revalidate ownership before any persistent state or credential write.
  if (activeAttemptId !== validation.attemptId || (controller.signal.aborted && !timedOut)) {
    return 'ignored';
  }

  let current: PendingOAuthAttempt | undefined;
  try {
    const stored = await sessionGet<Record<string, PendingOAuthAttempt>>([PENDING_AUTH_KEY]);
    current = stored[PENDING_AUTH_KEY];
  } catch {
    console.error('LeetSync OAuth: failed to verify attempt ownership.');
    return 'ignored';
  }

  if (
    activeAttemptId !== validation.attemptId ||
    !current ||
    current.attemptId !== validation.attemptId ||
    current.status !== 'exchanging'
  ) {
    return 'ignored';
  }

  if (!outcome.ok) {
    const errStatus = await publishAttemptError(
      validation.attemptId,
      sanitizeOAuthError(outcome.error),
    );
    if (errStatus === 'superseded') return 'ignored';
    console.error(`LeetSync OAuth: authorization failed (${outcome.error}).`);
    return 'error';
  }

  const persisted = await github.persistVerifiedCredentials(
    {
      accessToken: outcome.accessToken,
      username: outcome.username,
    },
    {
      // Revalidated synchronously after sync.get and immediately before sync.set.
      canCommit: () => activeAttemptId === validation.attemptId,
    },
  );

  if (!persisted.ok) {
    if (persisted.error === 'superseded' || activeAttemptId !== validation.attemptId) {
      return 'ignored';
    }
    const errStatus = await publishAttemptError(
      validation.attemptId,
      sanitizeOAuthError(persisted.error),
    );
    if (errStatus === 'superseded') return 'ignored';
    console.error('LeetSync OAuth: failed to persist verified credentials.');
    return 'error';
  }

  if (activeAttemptId !== validation.attemptId) {
    return 'ignored';
  }

  await sessionRemove([PENDING_AUTH_KEY, AUTH_ERROR_KEY]).catch(() => {});
  return 'success';
}

export function resetOAuthCoordinatorForTests(): void {
  activeAttemptId = null;
  claimedAttemptIds.clear();
  activeAttemptAbort = null;
}
