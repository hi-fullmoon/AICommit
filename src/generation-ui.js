import chalk from 'chalk';
import ora from 'ora';

import { startReasoningStream } from './ui.js';

// Run one provider task with the shared spinner, streamed-reasoning, and
// Ctrl+C lifecycle used by both normal and split commit flows. Callers keep
// ownership of retries and error presentation because those policies differ.
export async function runModelTask({
  spinnerText,
  reasoning,
  machineOutput = false,
  cancelMessage,
  failureMessage,
  successMessage,
  task,
  analysisBudget = null,
}) {
  const spinner = machineOutput
    ? null
    : ora({ text: chalk.dim(spinnerText), color: 'cyan' }).start();
  let liveReasoning;
  let progressStatus = 'Thinking…';
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  const stream =
    reasoning && reasoning.mode !== 'off' && !machineOutput
      ? {
          onProgress(status) {
            progressStatus = status;
            if (liveReasoning) liveReasoning.setProgress(status);
            else if (spinner?.isSpinning) spinner.text = chalk.dim(status);
          },
          onReasoningDelta(chunk) {
            if (!interactive) return;
            if (!liveReasoning) {
              spinner?.stop();
              liveReasoning = startReasoningStream(
                reasoning.maxDisplayChars,
                chunk,
                progressStatus,
              );
              return;
            }
            liveReasoning.append(chunk);
          },
        }
      : null;

  const cancelOnSigint = machineOutput
    ? null
    : () => {
        spinner?.stop();
        console.log(chalk.dim(`\n  ${cancelMessage}\n`));
        process.exit(130); // 128 + SIGINT
      };
  if (cancelOnSigint) process.on('SIGINT', cancelOnSigint);

  try {
    let result;
    analysisBudget?.startRound();
    try {
      result = await task(stream);
    } finally {
      analysisBudget?.endRound();
    }
    if (liveReasoning) await liveReasoning.stop();
    spinner?.succeed(successMessage(result));
    return result;
  } catch (err) {
    if (liveReasoning) await liveReasoning.stop();
    spinner?.fail(chalk.red(failureMessage));
    throw err;
  } finally {
    if (cancelOnSigint) process.removeListener('SIGINT', cancelOnSigint);
  }
}
