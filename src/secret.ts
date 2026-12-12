/** Repository password for the CLI: ARCA_PASSWORD, a file (`--password-file`/ARCA_PASSWORD_FILE) or a terminal prompt. */
import { readFile } from "node:fs/promises";

export async function readSecret(promptText: string): Promise<string> {
  if (!process.stdin.isTTY) {
    for await (const line of console) return line;
    throw new Error("No password given");
  }
  process.stderr.write(promptText);
  Bun.spawnSync(["stty", "-echo"], { stdin: "inherit" });
  try {
    for await (const line of console) return line;
    return "";
  } finally {
    Bun.spawnSync(["stty", "echo"], { stdin: "inherit" });
    process.stderr.write("\n");
  }
}

export async function password(file?: string): Promise<string> {
  if (process.env.ARCA_PASSWORD) return process.env.ARCA_PASSWORD;
  const f = file ?? process.env.ARCA_PASSWORD_FILE;
  if (f) return (await readFile(f, "utf8")).replace(/\r?\n$/, "");
  return readSecret("Repository password: ");
}

/** Password of the repository a copy goes to: ARCA_TO_PASSWORD, a file (`--to-password-file`/ARCA_TO_PASSWORD_FILE) or a prompt. */
export async function targetPassword(file?: string): Promise<string> {
  if (process.env.ARCA_TO_PASSWORD) return process.env.ARCA_TO_PASSWORD;
  const f = file ?? process.env.ARCA_TO_PASSWORD_FILE;
  if (f) return (await readFile(f, "utf8")).replace(/\r?\n$/, "");
  if (!process.stdin.isTTY) throw new Error("No password for the repository to copy to (ARCA_TO_PASSWORD or --to-password-file)");
  return readSecret("Password of the repository to copy to: ");
}
