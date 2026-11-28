import { spawn as nodeSpawn } from 'node:child_process';
import { writeFileAtomic } from '../util/fs.ts';
import { UsageError } from '../util/errors.ts';

const CHECK = 'check it is installed and on PATH (on Windows, a real .exe, not a .cmd shim)';
const NEEDS = 'capture needs: capture <out-file> -- <program> [args...]';

/** The arguments of `perc capture <out-file> -- <program> [args...]`. */
export function captureArgs(args: readonly string[]): { outFile: string; argv: string[] } {
  const [outFile, sep, ...argv] = args;
  if (outFile === undefined || outFile.startsWith('-') || sep !== '--' || argv.length === 0) throw new UsageError(NEEDS);
  return { outFile, argv };
}

/**
 * Runs `argv` without a shell, echoing its standard output to `stdout` and saving it to `outFile` once it exits
 * (a script step's `stdout: <key>`). Resolves with the program's exit code (1 when a signal ended it).
 */
export async function capture(
  outFile: string,
  argv: string[],
  deps: { spawn?: typeof nodeSpawn; stdout?: NodeJS.WritableStream } = {},
): Promise<number> {
  const spawn = deps.spawn ?? nodeSpawn;
  const stdout = deps.stdout ?? process.stdout;
  const [program, ...args] = argv;
  const chunks: Buffer[] = [];
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn(program!, args, { shell: false, stdio: ['inherit', 'pipe', 'inherit'] });
    child.stdout!.on('data', (c: Buffer) => {
      chunks.push(c);
      stdout.write(c);
    });
    child.on('error', (err) => reject(new Error(`capture: cannot run "${program}": ${err.message}; ${CHECK}`)));
    child.on('close', (c: number | null) => resolve(c ?? 1));
  });
  await writeFileAtomic(outFile, Buffer.concat(chunks).toString('utf8'));
  return code;
}
