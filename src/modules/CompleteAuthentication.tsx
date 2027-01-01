import {
  Button,
  FormControl,
  FormErrorMessage,
  FormHelperText,
  Heading,
  Input,
  InputGroup,
  Text,
  VStack,
} from '@chakra-ui/react';
import { useEffect, useState } from 'react';
import { BsGithub } from 'react-icons/bs';
import { SiLeetcode } from 'react-icons/si';
import { useNavigate } from 'react-router-dom';
import Logo from '../components/Logo';
import { GithubHandler } from '../handlers';
import { AUTH_ERROR_KEY, getOAuthError, parseOAuthErrorRecord } from '../utils/github-oauth';
import { Footer } from './Footer';

const AuthorizeWithGithub = ({ nextStep }: { nextStep: Function }) => {
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [username, setUsername] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const handleClicked = () => {
    setAuthError(null);
    setIsStarting(true);
    chrome.runtime.sendMessage({ type: 'start-github-oauth' }, (response) => {
      setIsStarting(false);
      if (chrome.runtime.lastError) {
        setAuthError('Could not start GitHub authentication. Please try again.');
        return;
      }
      if (response && response.ok === false) {
        setAuthError(response.message || 'Could not start GitHub authentication. Please try again.');
      }
    });
  };
  useEffect(() => {
    if (accessToken && accessToken.length > 0 && username && username.length > 0) {
      nextStep();
    }
  }, [accessToken, username]);

  useEffect(() => {
    chrome.storage.sync.get(['github_leetsync_token', 'github_username'], (result) => {
      if (result.github_leetsync_token && result.github_username) {
        setAccessToken(result.github_leetsync_token);
        setUsername(result.github_username);
      }
    });
    void getOAuthError().then((err) => {
      if (err) setAuthError(err);
    });

    const handleStorageChange = (
      changes: { [key: string]: chrome.storage.StorageChange },
      areaName: string,
    ) => {
      if (areaName === 'session' && AUTH_ERROR_KEY in changes) {
        setAuthError(parseOAuthErrorRecord(changes[AUTH_ERROR_KEY].newValue));
      }
      if (
        areaName === 'sync' &&
        ('github_leetsync_token' in changes || 'github_username' in changes)
      ) {
        chrome.storage.sync.get(['github_leetsync_token', 'github_username'], (result) => {
          if (result.github_leetsync_token && result.github_username) {
            setAccessToken(result.github_leetsync_token);
            setUsername(result.github_username);
          }
        });
      }
    };
    chrome.storage.onChanged.addListener(handleStorageChange);
    return () => {
      chrome.storage.onChanged.removeListener(handleStorageChange);
    };
  }, []);

  return (
    <VStack w="100%">
      <VStack pb={4}>
        <Heading size="md">Authorize with GitHub</Heading>
        <Text color="GrayText" fontSize={'sm'} w="95%" textAlign={'center'}>
          Before we can push code to your selected repository, we need access to your GitHub
          account. <br />
        </Text>
      </VStack>
      <Button
        colorScheme={'blackAlpha'}
        bg="blackAlpha.800"
        w="95%"
        leftIcon={<BsGithub />}
        color="whiteAlpha.900"
        border={'1px solid'}
        borderColor={'gray.200'}
        _hover={{ bg: 'blackAlpha.700' }}
        onClick={handleClicked}
        isLoading={isStarting}
        isDisabled={isStarting}
      >
        Login with GitHub
      </Button>
      {authError && (
        <Text color="red.500" fontSize={'xs'} w="95%" textAlign={'center'} role="alert">
          {authError}
        </Text>
      )}
      <small>You can revoke access at any time.</small>
    </VStack>
  );
};
const AuthorizeWithLeetCode = ({ nextStep }: { nextStep: Function }) => {
  const [leetcodeSession, setLeetcodeSession] = useState<string | null>(null);

  const handleClicked = () => {
    const authUrl = `https://leetcode.com/accounts/login/`;
    chrome.storage.sync.set({ pipe_leethub: true }, () => {
      chrome.tabs.create({ url: authUrl, active: true }, function (x) {
        chrome.tabs.getCurrent(function (tab) {
          if (!tab?.id) return;
          chrome.tabs.remove(tab?.id, function () {});
        });
      });
    });
  };
  useEffect(() => {
    if (leetcodeSession && leetcodeSession.length > 0) {
      nextStep();
    }
  }, [leetcodeSession]);

  useEffect(() => {
    chrome.storage.sync.get(['leetcode_session'], (result) => {
      if (result.leetcode_session) {
        setLeetcodeSession(result.leetcode_session);
      }
    });
  }, []);

  return (
    <VStack w="100%">
      <VStack>
        <Heading size="md">Authorize LeetCode</Heading>
        <Text color="GrayText" fontSize={'sm'} w="90%" textAlign={'center'}>
          To sync your submissions on LeetCode, we need access to your account first.
        </Text>
      </VStack>

      <Button colorScheme={'yellow'} w="100%" onClick={handleClicked} leftIcon={<SiLeetcode />}>
        Login with LeetCode
      </Button>
    </VStack>
  );
};
const SelectRepositoryStep = ({ nextStep }: { nextStep: Function }) => {
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [repositoryURL, setRepositoryURL] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();

  const handleLinkRepo = async () => {
    if (!repositoryURL) return setError('Repository URL is required');
    if (!accessToken) return setError('Access token is required');

    const repoName = repositoryURL.split('/').pop();
    const username = repositoryURL.split('/').slice(-2)[0];
    if (!repoName || !username) {
      return setError('Invalid repository URL');
    }

    setLoading(true);
    const github = new GithubHandler();
    const isFound = await github.checkIfRepoExists(`${username}/${repoName}`);
    setLoading(false);
    if (!isFound) {
      return setError('Repository not found');
    }
    chrome.storage.sync.set({ github_leetsync_repo: repoName }, () => {
      console.log('Repository Linked Successfully');
      navigate(0);
    });
  };

  useEffect(() => {
    chrome.storage.sync.get(['github_leetsync_token'], (result) => {
      if (!result.github_leetsync_token) return;
      setAccessToken(result.github_leetsync_token);
    });
  }, []);

  return (
    <VStack w="100%">
      <VStack>
        <Heading size="md">Link a Repository</Heading>
        <Text color="GrayText" fontSize={'sm'} w="90%" textAlign={'center'}>
          One last step, we need to know which repository you want to push your code to 🤓
        </Text>
      </VStack>

      {/* If you add the size prop to `InputGroup`, it'll pass it to all its children. */}
      <FormControl isRequired isInvalid={!!error}>
        <InputGroup size="sm">
          <Input
            placeholder="Repository URL"
            value={repositoryURL}
            onChange={(e) => {
              setRepositoryURL(e.target.value);
            }}
          />
        </InputGroup>
        {!error ? (
          <FormHelperText fontSize={'xs'}>
            Paste the repository URL to push your submissions to.
          </FormHelperText>
        ) : (
          <FormErrorMessage fontSize={'xs'}>{error}</FormErrorMessage>
        )}
      </FormControl>
      <Button
        colorScheme={'gray'}
        w="100%"
        onClick={handleLinkRepo}
        isLoading={loading}
        isDisabled={loading || !repositoryURL}
        size="sm"
      >
        Link Repository
      </Button>
      <small>You can change this later.</small>
    </VStack>
  );
};

const StartOnboarding = ({ nextStep }: { nextStep: Function }) => {
  return (
    <VStack w="100%" h="100%" align="center" justify={'center'}>
      <Logo />
      <VStack w="100%">
        <Heading size="lg">Welcome 👋</Heading>
        <Text color="GrayText" fontSize={'sm'} w="90%" textAlign={'center'}>
          LeetSync is a Chrome extension that syncs your submissions to GitHub. Setup now.
        </Text>
      </VStack>

      <VStack w="100%" py={4}>
        <Button size="md" colorScheme={'green'} w="95%" onClick={() => nextStep()}>
          Complete Setup
        </Button>
        <Text fontSize={'xs'} color="gray.400">
          This will take less than 2 minutes
        </Text>
      </VStack>
      <Footer />
    </VStack>
  );
};

export { StartOnboarding, AuthorizeWithGithub, AuthorizeWithLeetCode, SelectRepositoryStep };
