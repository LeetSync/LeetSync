import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import Dashboard from '../modules/Dashboard';

let mockLatestDoughnutData: number[] | undefined;
let mockLatestProblemsPerDay: { [date: string]: number } | undefined;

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
    Image: ({ alt }: any) => ReactActual.createElement('img', { alt }),
    Link: wrap('a'),
    Text: wrap('p'),
    Tooltip: wrap('div'),
    VStack: wrap('div'),
  };
});

jest.mock('../components/Doughnut', () => ({
  __esModule: true,
  default: ({ data }: { data: { datasets?: { data?: number[] }[] } }) => {
    mockLatestDoughnutData = data.datasets?.[0]?.data;
    return <div data-testid="doughnut">{JSON.stringify(mockLatestDoughnutData)}</div>;
  },
}));

jest.mock('../components/StreakCounter', () => ({
  __esModule: true,
  default: ({ problemsPerDay }: { problemsPerDay?: { [date: string]: number } }) => {
    mockLatestProblemsPerDay = problemsPerDay;
    return <div data-testid="streak-counter" />;
  },
}));

jest.mock('../components/SettingsMenu', () => ({
  __esModule: true,
  default: () => <div data-testid="settings-menu" />,
}));

jest.mock('../modules/Footer', () => ({
  Footer: () => <div data-testid="footer" />,
}));

function mockSyncStorage(data: Record<string, unknown>) {
  const setMock = jest.fn();
  const removeMock = jest.fn();
  const clearMock = jest.fn();
  const getMock = jest.fn(
    (
      keys: string | string[] | Record<string, unknown> | null,
      callback?: (items: Record<string, unknown>) => void,
    ) => {
      let result: Record<string, unknown> = {};
      if (Array.isArray(keys)) {
        for (const key of keys) {
          if (key in data) result[key] = data[key];
        }
      } else if (typeof keys === 'string') {
        if (keys in data) result[keys] = data[keys];
      } else {
        result = { ...data };
      }
      if (callback) {
        callback(result);
        return;
      }
      return Promise.resolve(result);
    },
  );

  (global as any).chrome = {
    storage: {
      sync: {
        get: getMock,
        set: setMock,
        remove: removeMock,
        clear: clearMock,
      },
    },
  };

  return { getMock, setMock, removeMock, clearMock };
}

describe('Dashboard problemsSolved handling', () => {
  beforeEach(() => {
    mockLatestDoughnutData = undefined;
    mockLatestProblemsPerDay = undefined;
  });

  afterEach(() => {
    delete (global as any).chrome;
  });

  it('computes difficulty counts and streak from GithubHandler problemsSolved records without mutating storage', async () => {
    const { setMock, removeMock, clearMock } = mockSyncStorage({
      github_username: 'octocat',
      github_leetsync_repo: 'leetcode-solutions',
      problemsSolved: {
        'two-sum': {
          question: { difficulty: 'Easy', questionId: '1' },
          timestamp: Date.parse('2025-05-20T09:00:00Z'),
        },
        'valid-parentheses': {
          question: { difficulty: 'Easy', questionId: '20' },
          timestamp: Date.parse('2025-05-20T15:30:00Z'),
        },
        'add-two-numbers': {
          question: { difficulty: 'Medium', questionId: '2' },
          timestamp: Date.parse('2025-05-21T10:00:00Z'),
        },
        'median-of-two-sorted-arrays': {
          question: { difficulty: 'Hard', questionId: '4' },
          timestamp: Date.parse('2025-05-22T12:00:00Z'),
        },
      },
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText('3 day streak!')).toBeInTheDocument();
    });

    expect(mockLatestDoughnutData).toEqual([2, 1, 1]);
    expect(mockLatestProblemsPerDay).toEqual({
      '2025-05-20': 2,
      '2025-05-21': 1,
      '2025-05-22': 1,
    });
    expect(
      screen.getByText((_, element) => element?.tagName === 'DIV' && element.textContent === 'Easy2'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        (_, element) => element?.tagName === 'DIV' && element.textContent === 'Medium1',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText((_, element) => element?.tagName === 'DIV' && element.textContent === 'Hard1'),
    ).toBeInTheDocument();
    expect(setMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
    expect(clearMock).not.toHaveBeenCalled();
  });

  it('renders zero counts and initial streak message when problemsSolved is absent', async () => {
    mockSyncStorage({
      github_username: 'octocat',
      github_leetsync_repo: 'leetcode-solutions',
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText('Start your streak!')).toBeInTheDocument();
    });

    expect(mockLatestDoughnutData).toEqual([0, 0, 0]);
    expect(mockLatestProblemsPerDay).toBeUndefined();
  });

  it('ignores malformed stored entries while preserving valid difficulty counts and streak timestamps', async () => {
    mockSyncStorage({
      github_username: 'octocat',
      github_leetsync_repo: 'leetcode-solutions',
      problemsSolved: {
        'two-sum': {
          question: { difficulty: 'Easy', questionId: '1' },
          timestamp: Date.parse('2025-05-20T09:00:00Z'),
        },
        'timestamp-only-entry': {
          timestamp: Date.parse('2025-05-21T09:00:00Z'),
        },
        'null-entry': null,
        'missing-timestamp': {
          question: { difficulty: 'Hard', questionId: '4' },
        },
        'invalid-timestamp': {
          question: { difficulty: 'Medium', questionId: '2' },
          timestamp: Number.NaN,
        },
      },
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText('2 day streak!')).toBeInTheDocument();
    });

    expect(mockLatestDoughnutData).toEqual([1, 0, 0]);
    expect(mockLatestProblemsPerDay).toEqual({
      '2025-05-20': 1,
      '2025-05-21': 1,
    });
  });

  it('handles non-object problemsSolved storage values without throwing', async () => {
    mockSyncStorage({
      github_username: 'octocat',
      github_leetsync_repo: 'leetcode-solutions',
      problemsSolved: 'corrupted-value',
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText('Start your streak!')).toBeInTheDocument();
    });

    expect(mockLatestDoughnutData).toEqual([0, 0, 0]);
    expect(mockLatestProblemsPerDay).toBeUndefined();
  });
});
