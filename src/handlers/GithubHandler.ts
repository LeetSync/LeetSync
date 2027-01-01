import { GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_REDIRECT_URI } from '../constants';
import { QuestionDifficulty } from '../types/Question';
import { Submission } from '../types/Submission';

type DistributionType = {
  percentile: string;
  value: number;
};

const languagesToExtensions: Record<string, string> = {
  Python: '.py',
  Python3: '.py',
  'C++': '.cpp',
  C: '.c',
  Java: '.java',
  'C#': '.cs',
  JavaScript: '.js',
  Javascript: '.js',
  Ruby: '.rb',
  Swift: '.swift',
  Go: '.go',
  Kotlin: '.kt',
  Scala: '.scala',
  Rust: '.rs',
  PHP: '.php',
  TypeScript: '.ts',
  MySQL: '.sql',
  'MS SQL Server': '.sql',
  Oracle: '.sql',
  PostgreSQL: '.sql',
  'C++14': '.cpp',
  'C++17': '.cpp',
  'C++11': '.cpp',
  'C++98': '.cpp',
  'C++03': '.cpp',
  'C++20': '.cpp',
  'C++1z': '.cpp',
  'C++1y': '.cpp',
  'C++1x': '.cpp',
  'C++1a': '.cpp',
  CPP: '.cpp',
  Dart: '.dart',
  Elixir: '.ex',
};
interface GithubUser {
  id: number;
  avatar_url?: string | null;
  url: string;
  login: string;
  /* other user data can be added here, but not needed for now */
}
export type AccessTokenResult =
  | { ok: true; accessToken: string }
  | { ok: false; error: string; status?: number };
export type GithubUserResult =
  | { ok: true; user: GithubUser }
  | { ok: false; error: 'unauthorized' | 'user_verification_failed'; status?: number };
export type PersistCredentialsResult =
  | { ok: true }
  | { ok: false; error: 'storage_error' | 'superseded' };

const CREDENTIAL_KEYS = [
  'github_leetsync_token',
  'github_username',
  'github_leetsync_repo',
  'github_leetsync_subdirectory',
];
const SAFE_ERROR_CODE_RE = /^[a-z0-9_]{1,40}$/i;

function safeErrorCode(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return SAFE_ERROR_CODE_RE.test(trimmed) ? trimmed : fallback;
}

function normalizeLogin(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function callSync<T>(executor: (done: (value: T) => void) => void): Promise<T> {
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

const getSyncStorage = <T = Record<string, any>>(keys: string[]) =>
  callSync<T>((done) => chrome.storage.sync.get(keys, (res) => done((res ?? {}) as T)));
const setSyncStorage = (items: Record<string, unknown>) =>
  callSync<void>((done) => chrome.storage.sync.set(items, () => done()));

export default class GithubHandler {
  base_url: string = 'https://api.github.com';
  private client_secret: string | null = GITHUB_CLIENT_SECRET ?? '';
  private client_id: string | null = GITHUB_CLIENT_ID ?? '';
  private redirect_uri: string | null = GITHUB_REDIRECT_URI ?? '';
  private accessToken: string;
  private username: string;
  private repo: string;
  private github_leetsync_subdirectory: string;

  constructor() {
    //inject QuestionHandler dependency
    //fetch github_access_token, github_username, github_leetsync_repo from storage
    this.accessToken = '';
    this.username = '';
    this.repo = '';
    this.github_leetsync_subdirectory = '';

    chrome.storage.sync.get(CREDENTIAL_KEYS, (result) => {
      if (chrome.runtime?.lastError) return;
      const data = result ?? {};
      if (
        !data.github_leetsync_token ||
        !data.github_username ||
        !data.github_leetsync_repo
      ) {
        console.log('❌ GithubHandler: Missing Github Credentials');
      }
      if (!this.accessToken) this.accessToken = data['github_leetsync_token'] ?? '';
      if (!this.username) this.username = data['github_username'] ?? '';
      if (!this.repo) this.repo = data['github_leetsync_repo'] ?? '';
      if (!this.github_leetsync_subdirectory) {
        this.github_leetsync_subdirectory = data['github_leetsync_subdirectory'] ?? '';
      }
    });
  }
  async loadTokenFromStorage(): Promise<string> {
    return new Promise((resolve) => {
      chrome.storage.sync.get(['github_leetsync_token'], (result) => {
        if (chrome.runtime?.lastError) {
          resolve('');
          return;
        }
        const token = result?.['github_leetsync_token'];
        if (!token || typeof token !== 'string') {
          console.log('No access token found.');
          resolve('');
          return;
        }
        resolve(token);
      });
    });
  }
  async persistVerifiedCredentials(
    creds: { accessToken: string; username: string },
    options?: { canCommit?: () => boolean },
  ): Promise<PersistCredentialsResult> {
    try {
      const existing = await getSyncStorage<Record<string, unknown>>([
        'github_username',
        'github_leetsync_repo',
        'github_leetsync_subdirectory',
      ]);

      // Commit boundary: revalidate ownership synchronously after async read and immediately
      // before initiating chrome.storage.sync.set. Once invoked, Chrome cannot cancel the write.
      if (options?.canCommit && !options.canCommit()) {
        return { ok: false, error: 'superseded' };
      }

      const prevLogin = normalizeLogin(existing.github_username);
      const nextLogin = normalizeLogin(creds.username);
      const hasRepoBinding = Boolean(
        existing.github_leetsync_repo || existing.github_leetsync_subdirectory,
      );
      const shouldClearRepo =
        (prevLogin.length > 0 && prevLogin !== nextLogin) ||
        (prevLogin.length === 0 && hasRepoBinding);

      const payload: Record<string, string | null> = {
        github_leetsync_token: creds.accessToken,
        github_username: creds.username,
      };
      if (shouldClearRepo) {
        payload.github_leetsync_repo = null;
        payload.github_leetsync_subdirectory = null;
      }

      // Write credentials and cleared repo binding in one atomic storage.sync.set call.
      await setSyncStorage(payload);
      this.accessToken = creds.accessToken;
      this.username = creds.username;
      if (shouldClearRepo) {
        this.repo = '';
        this.github_leetsync_subdirectory = '';
      }
      return { ok: true };
    } catch {
      console.error('Failed to persist GitHub credentials.');
      return { ok: false, error: 'storage_error' };
    }
  }
  async fetchGithubUser(token: string, signal?: AbortSignal): Promise<GithubUserResult> {
    if (!token || typeof token !== 'string' || !token.trim()) {
      return { ok: false, error: 'user_verification_failed' };
    }

    let response: Response;
    try {
      response = await fetch(`${this.base_url}/user`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `token ${token}`,
        },
        signal,
      });
    } catch {
      console.error('Failed to reach GitHub user endpoint.');
      return { ok: false, error: 'user_verification_failed' };
    }

    let data: any;
    try {
      data = await response.json();
    } catch {
      console.error(`GitHub user verification returned invalid JSON (HTTP ${response.status}).`);
      return { ok: false, error: 'user_verification_failed', status: response.status };
    }

    // Side-effect-free: never delete existing stored credentials during candidate verification.
    if (response.status === 401 || data?.message === 'Bad credentials') {
      console.error('GitHub credentials rejected.');
      return { ok: false, error: 'unauthorized', status: response.status };
    }

    if (!response.ok || typeof data?.login !== 'string' || !data.login.trim()) {
      console.error(`GitHub user verification failed (HTTP ${response.status}).`);
      return { ok: false, error: 'user_verification_failed', status: response.status };
    }

    return { ok: true, user: data as GithubUser };
  }
  async fetchAccessToken(
    code: string,
    codeVerifier?: string,
    signal?: AbortSignal,
  ): Promise<AccessTokenResult> {
    if (!code || typeof code !== 'string' || !code.trim()) {
      return { ok: false, error: 'missing_code' };
    }

    const tokenUrl = 'https://github.com/login/oauth/access_token';
    const body: Record<string, string | null> = {
      code,
      client_id: this.client_id,
      redirect_uri: this.redirect_uri,
      client_secret: this.client_secret,
    };
    if (codeVerifier) {
      body.code_verifier = codeVerifier;
    }

    let response: Response;
    try {
      response = await fetch(tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch {
      console.error('Failed to reach GitHub token endpoint.');
      return { ok: false, error: 'network_error' };
    }

    let data: any;
    try {
      data = await response.json();
    } catch {
      console.error(`GitHub token exchange returned invalid JSON (HTTP ${response.status}).`);
      return { ok: false, error: 'invalid_response', status: response.status };
    }

    if (!response.ok) {
      const errorCode = safeErrorCode(data?.error, 'http_error');
      console.error(`GitHub token exchange failed (HTTP ${response.status}, ${errorCode}).`);
      return { ok: false, error: errorCode, status: response.status };
    }

    if (typeof data?.error === 'string' && data.error.trim()) {
      const errorCode = safeErrorCode(data.error, 'oauth_error');
      console.error(`GitHub token exchange failed (${errorCode}).`);
      return { ok: false, error: errorCode, status: response.status };
    }

    if (typeof data?.access_token !== 'string' || !data.access_token.trim()) {
      console.error('GitHub token exchange returned no access token.');
      return { ok: false, error: 'missing_access_token', status: response.status };
    }

    return { ok: true, accessToken: data.access_token };
  }
  async checkIfRepoExists(repo_name: string): Promise<boolean> {
    const trimmedRepoName = repo_name.replace('.git', '').trim();
    if (!trimmedRepoName) return false;
    const token = await this.loadTokenFromStorage();
    if (!token) return false;
    //check if repo exists in github user's account
    try {
      const response = await fetch(`${this.base_url}/repos/${trimmedRepoName}`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `token ${token}`,
        },
      });
      if (!response.ok) {
        return false;
      }
      const result = await response.json();
      if (!result || result.message === 'Not Found' || result.message === 'Bad credentials') {
        return false;
      }
      return true;
    } catch {
      console.error('Failed to verify GitHub repository.');
      return false;
    }
  }
  public getProblemExtension(lang: string) {
    return languagesToExtensions[lang];
  }

  /* Submissions Methods */
  async fileExists(path: string, fileName: string): Promise<string | null> {
    //check if the file exists in the path using the github API
    const url = `https://api.github.com/repos/${this.username}/${this.repo}/contents/${path}/${fileName}`;

    const uploadedFile = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
    })
      .then((x) => x.json())
      .catch((err) => console.log(err));

    if (uploadedFile.message === 'Not Found') {
      return null;
    }
    return uploadedFile.sha;
  }
  async upload(path: string, fileName: string, content: string, commitMessage: string) {
    const sha = await this.fileExists(path, fileName);
    //create a new file with the content
    const url = `https://api.github.com/repos/${this.username}/${this.repo}/contents/${path}/${fileName}`;
    const data = {
      message: commitMessage,
      content: btoa(unescape(encodeURIComponent(content))),
      sha, //if the file already exists, we need to pass the sha of the file otherwise it will be null
    };

    await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    })
      .then((x) => x.json())
      .catch((err) => console.log(err));
  }
  getDifficultyColor(difficulty: QuestionDifficulty) {
    switch (difficulty) {
      case 'Easy':
        return 'brightgreen';
      case 'Medium':
        return 'orange';
      case 'Hard':
        return 'red';
    }
  }
  createDifficultyBadge(difficulty: QuestionDifficulty) {
    return `<img src='https://img.shields.io/badge/Difficulty-${difficulty}-${this.getDifficultyColor(
      difficulty,
    )}' alt='Difficulty: ${difficulty}' />`;
  }
  async createReadmeFile(
    path: string,
    content: string,
    message: string,
    problemSlug: string,
    questionTitle: string,
    difficulty: QuestionDifficulty,
  ) {
    //check if that file already exists
    //if it does, Update the file with the new content
    //if it doesn't, create a new file with the content
    const mdContent = `<h2><a href="https://leetcode.com/problems/${problemSlug}">${questionTitle}</a></h2> ${this.createDifficultyBadge(
      difficulty,
    )}<hr>${content}`;

    await this.upload(path, 'README.md', mdContent, message);
  }
  async createNotesFile(path: string, notes: string, message: string, questionTitle: string) {
    //check if that file already exists
    //if it does, Update the file with the new content
    //if it doesn't, create a new file with the content
    const mdContent = `<h2>${questionTitle} Notes</h2><hr>${notes}`;

    await this.upload(path, 'Notes.md', mdContent, message);
  }
  async createSolutionFile(
    path: string,
    code: string,
    problemName: string, //the code
    lang: string, //.py, .cpp, .java etc
    stats: {
      memory: number;
      memoryDisplay: string;
      memoryPercentile: number;
      runtime: number;
      runtimeDisplay: string;
      runtimePercentile: number;
    },
  ) {
    //check if that file already exists
    //if it does, Update the file with the new content
    //if it doesn't, create a new file with the content
    const msg = `Time: ${stats.runtimeDisplay} (${stats.runtimePercentile.toFixed(2)}%) | Memory: ${
      stats.memoryDisplay
    } (${stats.memoryPercentile.toFixed(2)}%) - LeetSync`;
    await this.upload(path, `${problemName}${lang}`, code, msg);
  }

  private async refreshCredentials(): Promise<boolean> {
    try {
      const data = await getSyncStorage<Record<string, string | null>>(CREDENTIAL_KEYS);
      this.accessToken = data['github_leetsync_token'] ?? '';
      this.username = data['github_username'] ?? '';
      this.repo = data['github_leetsync_repo'] ?? '';
      this.github_leetsync_subdirectory = data['github_leetsync_subdirectory'] ?? '';
      return true;
    } catch {
      console.error('Failed to load GitHub credentials from storage.');
      return false;
    }
  }
  async submit(
    submission: Submission, //todo: define the submission type
  ): Promise<boolean> {
    const refreshed = await this.refreshCredentials();
    if (!refreshed || !this.accessToken || !this.username || !this.repo) return false;
    const {
      code,
      memory,
      memoryDisplay,
      memoryPercentile,
      runtime,
      runtimePercentile,
      runtimeDisplay,
      runtimeDistribution,
      lang,
      statusCode,
      question,
      notes,
    } = submission;

    if (statusCode !== 10) {
      //failed submission
      console.log('❌ Failed Attempt');
      return false;
    }
    //create a path for the files to be uploaded
    let basePath = `${question.questionFrontendId ?? question.questionId ?? 'unknown'}-${question.titleSlug}`;

    if (this.github_leetsync_subdirectory) {
      basePath = `${this.github_leetsync_subdirectory}/${basePath}`;
    }

    const { title, titleSlug, content, difficulty, questionId } = question;

    const langExtension = this.getProblemExtension(lang.verboseName);

    if (!langExtension) {
      console.log('❌ Language not supported');
      return false;
    }
    await this.createReadmeFile(
      basePath,
      content,
      `Added README.md file for ${title}`,
      titleSlug,
      title,
      difficulty,
    );
    if (notes && notes?.length) {
      await this.createNotesFile(basePath, notes, `Added Notes.md file for ${title}`, titleSlug);
    }

    await this.createSolutionFile(basePath, code, question.titleSlug, langExtension, {
      memory,
      memoryDisplay,
      memoryPercentile,
      runtime,
      runtimeDisplay,
      runtimePercentile,
    });

    const todayTimestamp = Date.now();

    chrome.storage.sync.set({
      lastSolved: { slug: titleSlug, timestamp: todayTimestamp },
    });

    //update the problems solved
    const { problemsSolved } = (await chrome.storage.sync.get('problemsSolved')) ?? {
      problemsSolved: [],
    }; //{slug: {...info}}

    chrome.storage.sync.set({
      problemsSolved: {
        ...problemsSolved,
        [titleSlug]: {
          question: {
            difficulty,
            questionId,
          },
          timestamp: todayTimestamp,
        },
      },
    });
    //create a new solution file with the code inside the folder
    return true;
  }
}
