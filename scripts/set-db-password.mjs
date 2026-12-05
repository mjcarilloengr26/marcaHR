// Point backend/.env's DATABASE_URL at a new Supabase database password, check
// it connects, and put the full DATABASE_URL on the clipboard for Render.
//
//   node scripts/set-db-password.mjs
//
// Copy the new password in Supabase first: it is read from the clipboard,
// never echoed, printed, or passed on the command line, so it stays out of the terminal
// scroll-back and shell history. Only the host and port are shown.
import { readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// SET_DB_ENV_FILE / SET_DB_NO_CLIPBOARD exist only so the script can be
// exercised against a throwaway copy without touching the real .env or clipboard.
const envPath = process.env.SET_DB_ENV_FILE || join(root, "backend", ".env");
const require = createRequire(join(root, "backend", "package.json"));
const { Client } = require("pg");

// The new password is read from the clipboard: copy it in Supabase, run this.
// Typing or pasting into a hidden prompt proved unreliable in some terminals
// (Ctrl+V arrives as a control character instead of the text), and the
// clipboard route keeps the password off the screen entirely. Piped input is
// accepted instead when stdin is not a terminal, which is how it is tested.
async function readPassword() {
  if (!process.stdin.isTTY) {
    let data = "";
    for await (const chunk of process.stdin) data += chunk;
    return data.trim();
  }
  return execSync('powershell -NoProfile -Command "Get-Clipboard -Raw"', { encoding: "utf8" }).trim();
}

const text = readFileSync(envPath, "utf8");
const eol = text.includes("\r\n") ? "\r\n" : "\n";
const lines = text.split(/\r?\n/);
const at = lines.findIndex((l) => l.startsWith("DATABASE_URL="));
if (at < 0) {
  console.error("No DATABASE_URL line in backend/.env");
  process.exit(1);
}
const url = new URL(lines[at].slice("DATABASE_URL=".length).replace(/^["']|["']$/g, ""));
console.log(`Database: ${url.hostname}:${url.port} (user ${url.username})`);

const password = await readPassword();
if (!password || /s/.test(password) || /^postgres(ql)?:/i.test(password) || password.length > 200) {
  console.error("The clipboard doesn't hold a database password (it is empty, has spaces or line breaks, or is a URL).");
  console.error("In Supabase, copy the new password, then run this again. backend/.env left unchanged.");
  process.exit(1);
}
console.log(`Read a ${password.length}-character password from the clipboard.`);
url.password = encodeURIComponent(password);
const next = url.toString();

// Supabase's pooler can keep accepting only the old password for a minute or
// so after a reset, so an authentication failure is retried for ~90 seconds
// before it is taken as a wrong password. Any other error fails at once.
const ATTEMPTS = 7;
for (let attempt = 1; ; attempt++) {
  process.stdout.write(attempt === 1 ? "Testing the new password… " : `  retrying (${attempt}/${ATTEMPTS})… `);
  const client = new Client({ connectionString: next, ssl: { rejectUnauthorized: false } });
  try {
    await client.connect();
    await client.query("SELECT 1");
    await client.end();
    console.log("connected ✓");
    break;
  } catch (err) {
    await client.end().catch(() => {});
    const authFailed = err.code === "28P01" || /password authentication failed/i.test(err.message);
    if (authFailed && attempt < ATTEMPTS) {
      console.log("not accepted yet — Supabase may still be applying the reset; waiting 15 s");
      await new Promise((r) => setTimeout(r, 15000));
      continue;
    }
    console.log("FAILED");
    console.error(`  ${err.message}`);
    console.error(authFailed
      ? "The clipboard password is not the database's current password. In Supabase, reset it once more, copy that password, and run this again."
      : "backend/.env left unchanged.");
    console.error("backend/.env left unchanged.");
    process.exit(1);
  }
}

copyFileSync(envPath, `${envPath}.bak`);
lines[at] = `DATABASE_URL=${next}`;
writeFileSync(envPath, lines.join(eol));
console.log(`✓ ${envPath} updated (previous copy saved alongside as .env.bak)`);

if (!process.env.SET_DB_NO_CLIPBOARD) {
  execSync("clip", { input: next });
  console.log("✓ full DATABASE_URL copied to the clipboard");
}
console.log("");
console.log("Now in Render → marca-hr-backend → Environment → Edit:");
console.log("  replace DATABASE_URL's value with the clipboard (Ctrl+V), then 'Save, rebuild, and deploy'.");
console.log("Afterwards delete backend/.env.bak — it holds the old password.");
