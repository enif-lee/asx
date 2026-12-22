import readline from 'node:readline';
import { Writable } from 'node:stream';

// Do not echo pasted tokens, including while editing a previous character.
export async function promptSecret(question: string): Promise<string> {
  if (!process.stdin.isTTY) return (await Bun.stdin.text()).trim();
  const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = readline.createInterface({ input: process.stdin, output: sink, terminal: true, historySize: 0 });
  process.stderr.write(`${question}: `);
  try {
    return await new Promise<string>((resolve) => {
      rl.once('SIGINT', () => resolve(''));
      rl.once('close', () => resolve(''));
      rl.question('', answer => resolve(answer.trim()));
    });
  } finally {
    rl.close();
    process.stderr.write('\n');
  }
}
