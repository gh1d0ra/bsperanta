// Adds a login to the site (users table in the bsperanta-versuri D1 database).
//
//   node scripts/add-user.js <username> "<title>" <permission>
//   e.g. node scripts/add-user.js band "Band" band
//
// The password is typed here, hidden, and only its PBKDF2 hash is stored (the
// format verifyPassword in src/worker.js reads). A permission without "admin"
// can read the songs but not change them. Needs `npx wrangler login`.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { spawnSync } = require("child_process");

const ITERATIONS = 100000; // the most Workers' PBKDF2 accepts

const [username, title, permission] = process.argv.slice(2);
if (!username || !title || !permission) {
  console.error('Usage: node scripts/add-user.js <username> "<title>" <permission>');
  process.exit(1);
}

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(s); };
    rl.question(question, (answer) => { rl.close(); process.stdout.write("\n"); resolve(answer); });
  });
}

const sql = (s) => `'${String(s).replace(/'/g, "''")}'`;

(async () => {
  const pw = await askHidden(`Password for ${username}: `);
  const again = await askHidden("Again: ");
  if (!pw || pw !== again) { console.error("The passwords are empty or do not match."); process.exit(1); }
  if (pw.length < 8) { console.error("Use at least 8 characters."); process.exit(1); }

  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(pw, salt, ITERATIONS, 32, "sha256").toString("hex");
  const stored = `pbkdf2$${ITERATIONS}$${salt.toString("hex")}$${hash}`;

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "add-user-")), "add-user.sql");
  fs.writeFileSync(
    file,
    `INSERT INTO users (name, password, user_title, permission)
     SELECT ${sql(username)}, ${sql(stored)}, ${sql(title)}, ${sql(permission)}
     WHERE NOT EXISTS (SELECT 1 FROM users WHERE LOWER(name) = LOWER(${sql(username)}));`
  );
  const res = spawnSync("npx", ["wrangler", "d1", "execute", "bsperanta-versuri", "--remote", "--json", "--file", `"${file}"`], {
    shell: true,
    encoding: "utf8",
  });
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  if (res.status !== 0) { console.error(res.stdout || res.stderr); process.exit(1); }
  const changes = JSON.parse(res.stdout)[0].meta.changes;
  console.log(changes ? `Added "${username}" (${permission}).` : `"${username}" already exists; nothing changed.`);
})();
