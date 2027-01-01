import '@testing-library/jest-dom';
import { execFileSync } from 'child_process';
import path from 'path';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import Dashboard from '../modules/Dashboard';
import StreakCounter from '../components/StreakCounter';
import { formatProblemsPerDay, hasSolvedAProblemToday } from '../utils/streak.helper';

// Jest 27 (react-scripts 5) cannot resolve @chakra-ui/react v2 subpath exports.
jest.mock('@chakra-ui/react', () => {
  const ReactActual = require('react');
  const wrap =
    (tag: string) =>
    ({ children, onClick, 'aria-label': ariaLabel }: any) =>
      ReactActual.createElement(tag, { onClick, 'aria-label': ariaLabel }, children);

  return {
    Box: wrap('div'),
    Container: wrap('div'),
    Heading: wrap('h2'),
    HStack: wrap('div'),
    IconButton: wrap('button'),
    Image: ({ alt, height }: any) =>
      ReactActual.createElement('img', { alt, 'data-height': height }),
    Link: wrap('a'),
    Text: wrap('p'),
    Tooltip: wrap('div'),
    VStack: wrap('div'),
  };
});

jest.mock('../components/Doughnut', () => ({
  __esModule: true,
  default: ({ data }: { data: { datasets?: { data?: number[] }[] } }) => (
    <div data-testid="doughnut">{JSON.stringify(data.datasets?.[0]?.data)}</div>
  ),
}));

jest.mock('../components/SettingsMenu', () => ({
  __esModule: true,
  default: () => <div data-testid="settings-menu" />,
}));

jest.mock('../modules/Footer', () => ({
  Footer: () => <div data-testid="footer" />,
}));

jest.mock('react-icons/ai', () => {
  const ReactActual = require('react');
  return {
    AiFillCheckCircle: ({ color }: { color?: string }) =>
      ReactActual.createElement('span', {
        'data-testid': 'day-icon',
        'data-icon': 'filled-check',
        'data-color': color,
      }),
    AiTwotoneCheckCircle: ({ color }: { color?: string }) =>
      ReactActual.createElement('span', {
        'data-testid': 'day-icon',
        'data-icon': 'twotone-check',
        'data-color': color,
      }),
    AiFillCloseCircle: ({ color }: { color?: string }) =>
      ReactActual.createElement('span', {
        'data-testid': 'day-icon',
        'data-icon': 'close',
        'data-color': color,
      }),
  };
});

function mockSyncStorage(data: Record<string, unknown>) {
  (global as any).chrome = {
    storage: {
      sync: {
        get: jest.fn(
          (
            keys: string | string[] | Record<string, unknown> | null,
            callback?: (items: Record<string, unknown>) => void,
          ) => {
            const result: Record<string, unknown> = {};
            if (Array.isArray(keys)) {
              for (const key of keys) {
                if (key in data) result[key] = data[key];
              }
            } else if (typeof keys === 'string') {
              if (keys in data) result[keys] = data[keys];
            } else {
              Object.assign(result, data);
            }
            if (callback) {
              callback(result);
              return;
            }
            return Promise.resolve(result);
          },
        ),
        set: jest.fn(),
        remove: jest.fn(),
        clear: jest.fn(),
      },
    },
  };
}

function runStreakHelperInTimezone(
  tz: string,
  nowIso: string,
  timestamps: number[],
): {
  todayKey: string;
  perDay: { [date: string]: number };
  solvedFlags: boolean[];
  lastFiveKeys: string[];
} {
  const helperPath = path.resolve(__dirname, '../utils/streak.helper.ts');
  const script = `
    const babel = require('@babel/core');
    const fs = require('fs');
    const path = require('path');
    const titles = JSON.parse(fs.readFileSync(path.join(path.dirname(${JSON.stringify(helperPath)}), 'streak_levels_messages.json'), 'utf8'));
    const source = fs.readFileSync(${JSON.stringify(helperPath)}, 'utf8');
    const { code } = babel.transformSync(source, {
      filename: ${JSON.stringify(helperPath)},
      presets: ['@babel/preset-env', '@babel/preset-typescript'],
    });
    const mod = { exports: {} };
    const fn = new Function('require', 'module', 'exports', code);
    fn((id) => (id === './streak_levels_messages.json' ? titles : require(id)), mod, mod.exports);
    const { formatDateKey, formatProblemsPerDay } = mod.exports;
    const now = new Date(${JSON.stringify(nowIso)});
    const timestamps = ${JSON.stringify(timestamps)};
    const todayKey = formatDateKey(now);
    const perDay = formatProblemsPerDay(timestamps.map((timestamp) => ({ timestamp })));
    const solvedFlags = timestamps.map((ts) => formatDateKey(ts) === todayKey);
    const lastFiveKeys = [4, 3, 2, 1, 0].map((dayIdx) => {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayIdx, 12);
      return formatDateKey(d);
    });
    console.log(JSON.stringify({ todayKey, perDay, solvedFlags, lastFiveKeys }));
  `;
  const output = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, TZ: tz },
    encoding: 'utf8',
  });
  return JSON.parse(output.trim());
}

describe('Streak visualization date-key regression', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    delete (global as any).chrome;
  });

  it('shows eyes icon and grey today tick when no problems are solved', async () => {
    jest.setSystemTime(new Date(2025, 4, 21, 10, 0, 0));
    mockSyncStorage({
      github_username: 'octocat',
      github_leetsync_repo: 'leetcode-solutions',
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText('Start your streak!')).toBeInTheDocument();
    });

    expect(screen.queryByAltText('flame')).not.toBeInTheDocument();
    expect(screen.getByText('\u{1F440}')).toBeInTheDocument();

    const icons = screen.getAllByTestId('day-icon');
    expect(icons).toHaveLength(5);
    expect(icons[4]).toHaveAttribute('data-icon', 'twotone-check');
    expect(icons[4]).toHaveAttribute('data-color', '#E8E4E4');
    expect(screen.getByTestId('doughnut')).toHaveTextContent('[0,0,0]');
  });

  it('shows flame and yellow today tick when one problem is solved today', async () => {
    jest.setSystemTime(new Date(2025, 4, 21, 12, 0, 0));
    mockSyncStorage({
      github_username: 'octocat',
      github_leetsync_repo: 'leetcode-solutions',
      problemsSolved: {
        'two-sum': {
          question: { difficulty: 'Easy', questionId: '1' },
          timestamp: new Date(2025, 4, 21, 10, 0, 0).getTime(),
        },
      },
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText('1 day streak!')).toBeInTheDocument();
    });

    const flame = screen.getByAltText('flame');
    expect(flame).toBeInTheDocument();
    expect(flame).toHaveAttribute('data-height', 'clamp(20px, 40px, 130px)');
    expect(screen.queryByText('\u{1F440}')).not.toBeInTheDocument();

    const icons = screen.getAllByTestId('day-icon');
    expect(icons[4]).toHaveAttribute('data-icon', 'filled-check');
    expect(icons[4]).toHaveAttribute('data-color', '#FCC34A');
    expect(screen.getByTestId('doughnut')).toHaveTextContent('[1,0,0]');
  });

  it('scales flame height and keeps yellow tick for multiple problems solved today', async () => {
    jest.setSystemTime(new Date(2025, 4, 21, 20, 0, 0));
    mockSyncStorage({
      github_username: 'octocat',
      github_leetsync_repo: 'leetcode-solutions',
      problemsSolved: {
        'two-sum': {
          question: { difficulty: 'Easy', questionId: '1' },
          timestamp: new Date(2025, 4, 21, 9, 0, 0).getTime(),
        },
        'add-two-numbers': {
          question: { difficulty: 'Medium', questionId: '2' },
          timestamp: new Date(2025, 4, 21, 19, 0, 0).getTime(),
        },
      },
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText('1 day streak!')).toBeInTheDocument();
    });

    const flame = screen.getByAltText('flame');
    expect(flame).toHaveAttribute('data-height', 'clamp(20px, 60px, 130px)');

    const icons = screen.getAllByTestId('day-icon');
    expect(icons[4]).toHaveAttribute('data-icon', 'filled-check');
    expect(icons[4]).toHaveAttribute('data-color', '#FCC34A');
    expect(screen.getByTestId('doughnut')).toHaveTextContent('[1,1,0]');
  });

  it('marks consecutive solved days with yellow ticks in StreakCounter and Dashboard', async () => {
    jest.setSystemTime(new Date(2025, 4, 21, 15, 0, 0));
    mockSyncStorage({
      github_username: 'octocat',
      github_leetsync_repo: 'leetcode-solutions',
      problemsSolved: {
        p1: {
          question: { difficulty: 'Easy', questionId: '1' },
          timestamp: new Date(2025, 4, 19, 9, 0, 0).getTime(),
        },
        p2: {
          question: { difficulty: 'Medium', questionId: '2' },
          timestamp: new Date(2025, 4, 20, 18, 0, 0).getTime(),
        },
        p3: {
          question: { difficulty: 'Hard', questionId: '4' },
          timestamp: new Date(2025, 4, 21, 8, 30, 0).getTime(),
        },
      },
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText('3 day streak!')).toBeInTheDocument();
    });

    expect(screen.getByAltText('flame')).toBeInTheDocument();
    const icons = screen.getAllByTestId('day-icon');
    expect(icons.map((el) => el.getAttribute('data-color'))).toEqual([
      '#E8E4E4',
      '#E8E4E4',
      '#FCC34A',
      '#FCC34A',
      '#FCC34A',
    ]);
    expect(icons.slice(2).every((el) => el.getAttribute('data-icon') === 'filled-check')).toBe(
      true,
    );
  });

  it('splits submissions across local midnight accurately', async () => {
    jest.setSystemTime(new Date(2025, 4, 21, 0, 30, 0));
    const justBeforeMidnight = new Date(2025, 4, 20, 23, 59, 59, 999).getTime();
    const justAfterMidnight = new Date(2025, 4, 21, 0, 0, 0, 0).getTime();

    expect(
      formatProblemsPerDay([{ timestamp: justBeforeMidnight }, { timestamp: justAfterMidnight }]),
    ).toEqual({
      '2025-05-20': 1,
      '2025-05-21': 1,
    });
    expect(hasSolvedAProblemToday(justBeforeMidnight)).toBe(false);
    expect(hasSolvedAProblemToday(justAfterMidnight)).toBe(true);

    mockSyncStorage({
      github_username: 'octocat',
      github_leetsync_repo: 'leetcode-solutions',
      problemsSolved: {
        prev: {
          question: { difficulty: 'Easy', questionId: '1' },
          timestamp: justBeforeMidnight,
        },
        curr: {
          question: { difficulty: 'Medium', questionId: '2' },
          timestamp: justAfterMidnight,
        },
      },
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText('2 day streak!')).toBeInTheDocument();
    });

    expect(screen.getByAltText('flame')).toBeInTheDocument();
    const icons = screen.getAllByTestId('day-icon');
    expect(icons[3]).toHaveAttribute('data-color', '#FCC34A');
    expect(icons[4]).toHaveAttribute('data-color', '#FCC34A');
  });

  it('uses local calendar dates in Asia/Kolkata around UTC midnight', () => {
    // 2025-05-21 00:30 IST is 2025-05-20 19:00 UTC.
    const result = runStreakHelperInTimezone('Asia/Kolkata', '2025-05-21T00:30:00+05:30', [
      Date.parse('2025-05-20T23:59:59+05:30'), // 18:29:59Z
      Date.parse('2025-05-21T00:00:00+05:30'), // 18:30:00Z
    ]);

    expect(result.todayKey).toBe('2025-05-21');
    expect(result.perDay).toEqual({
      '2025-05-20': 1,
      '2025-05-21': 1,
    });
    expect(result.solvedFlags).toEqual([false, true]);
  });

  it('uses local calendar dates in America/New_York around UTC midnight', () => {
    // 2025-05-20 23:30 EDT is 2025-05-21 03:30 UTC.
    const result = runStreakHelperInTimezone('America/New_York', '2025-05-20T23:30:00-04:00', [
      Date.parse('2025-05-19T23:59:59-04:00'), // 2025-05-20T03:59:59Z
      Date.parse('2025-05-20T23:15:00-04:00'), // 2025-05-21T03:15:00Z
    ]);

    expect(result.todayKey).toBe('2025-05-20');
    expect(result.perDay).toEqual({
      '2025-05-19': 1,
      '2025-05-20': 1,
    });
    expect(result.solvedFlags).toEqual([false, true]);
  });

  it('preserves calendar days across America/New_York spring-forward and fall-back DST transitions', () => {
    // Spring-forward: 2025-03-10 00:30 EDT (subtracting 2 * 86400000ms skips 2025-03-08).
    const spring = runStreakHelperInTimezone('America/New_York', '2025-03-10T00:30:00-04:00', []);
    expect(spring.lastFiveKeys).toEqual([
      '2025-03-06',
      '2025-03-07',
      '2025-03-08',
      '2025-03-09',
      '2025-03-10',
    ]);

    // Fall-back: 2025-11-02 23:30 EST (subtracting 1 * 86400000ms duplicates 2025-11-02).
    const fall = runStreakHelperInTimezone('America/New_York', '2025-11-02T23:30:00-05:00', []);
    expect(fall.lastFiveKeys).toEqual([
      '2025-10-29',
      '2025-10-30',
      '2025-10-31',
      '2025-11-01',
      '2025-11-02',
    ]);
  });

  it('renders StreakCounter completion ticks using local calendar arithmetic across DST', () => {
    // Set local date right after midnight; component must match calendar date keys, not 86400000ms offsets.
    jest.setSystemTime(new Date(2025, 2, 10, 0, 30, 0));
    const { rerender } = render(
      <StreakCounter
        problemsPerDay={{
          '2025-03-08': 1,
          '2025-03-10': 1,
        }}
      />,
    );
    expect(screen.getAllByTestId('day-icon').map((el) => el.getAttribute('data-color'))).toEqual([
      '#E8E4E4',
      '#E8E4E4',
      '#FCC34A',
      '#E8E4E4',
      '#FCC34A',
    ]);

    jest.setSystemTime(new Date(2025, 10, 2, 23, 30, 0));
    rerender(
      <StreakCounter
        problemsPerDay={{
          '2025-11-01': 1,
          '2025-11-02': 1,
        }}
      />,
    );
    expect(screen.getAllByTestId('day-icon').map((el) => el.getAttribute('data-color'))).toEqual([
      '#E8E4E4',
      '#E8E4E4',
      '#E8E4E4',
      '#FCC34A',
      '#FCC34A',
    ]);
  });
});
