export async function withCommandCancellation(
  run: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  let exitCode: number | undefined;
  const removeHandlers = () => {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  };
  const cancel = (signal: NodeJS.Signals) => {
    removeHandlers();
    exitCode = signal === 'SIGINT' ? 130 : 143;
    controller.abort();
  };
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    await run(controller.signal);
  } finally {
    if (exitCode !== undefined) process.exitCode = exitCode;
    removeHandlers();
  }
}
