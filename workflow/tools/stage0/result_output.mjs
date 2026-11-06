import { summarizeProductionResult } from "../runner/result_validation.mjs";

export async function writeProductionResult(report, stdout = process.stdout) {
  const output = `${JSON.stringify(summarizeProductionResult(report))}\n`;
  // Stage handlers can leave handles open, so main must still exit explicitly.
  // Wait for the pipe write to finish before that exit can discard queued output.
  await new Promise((resolve, reject) => {
    stdout.write(output, (error) => error ? reject(error) : resolve());
  });
}
