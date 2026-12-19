import { beforeAll, type RunnerTestSuite } from 'vitest';

function rejectRetries(suite: Readonly<RunnerTestSuite>) {
  for (const task of suite.tasks) {
    if (task.type === 'suite') {
      rejectRetries(task);
      continue;
    }
    const retry = task.retry;
    const count = typeof retry === 'number' ? retry : retry?.count;
    if ((count ?? 0) > 0) {
      throw new Error(`Remove the Vitest retry from "${task.name}".`);
    }
  }
}

// eslint-disable-next-line no-empty-pattern -- Vitest parses fixture parameters and requires destructuring.
beforeAll(({}, suite) => rejectRetries(suite));
