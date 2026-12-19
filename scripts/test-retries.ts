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

beforeAll(({}, suite) => rejectRetries(suite));
