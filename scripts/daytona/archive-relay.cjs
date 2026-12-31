// Evaluated via node -e. Neither message text nor encryption keys go into arguments.
const crypto = require("node:crypto");
const fs = require("node:fs");
const {spawnSync} = require("node:child_process");
const [action, env, thread, target, code] = process.argv.slice(1);
const home = "/home/user";
const exporting = action === "export-text";
if (fs.readFileSync(home + "/.t3/userdata/environment-id", "utf8").trim() !== (exporting ? env : target))
  process.exit(2);
const data = fs.readFileSync(0);
const key = data.subarray(0, 32);
let input;
if (!exporting) {
  const cipher = crypto.createDecipheriv("aes-256-gcm", key, data.subarray(32, 44));
  cipher.setAuthTag(data.subarray(44, 60));
  input = Buffer.concat([cipher.update(data.subarray(60)), cipher.final()]);
}
const result = spawnSync("/usr/bin/python3", ["-I", "-c", code, "/usr/local/bin/devbox",
  home + "/.t3", home + "/code", action, env, thread],
  {input, maxBuffer: 16 * 1024 * 1024, timeout: 85000});
if (result.status !== 0) process.exit(3);
if (exporting) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const body = Buffer.concat([cipher.update(result.stdout), cipher.final()]);
  process.stdout.write(Buffer.concat([nonce, cipher.getAuthTag(), body]));
} else {
  const {env, thread, mode, seq, messages, chunks} = JSON.parse(result.stdout);
  process.stdout.write(JSON.stringify({env, thread, mode, seq, messages, chunks}));
}
