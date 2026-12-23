import { spawnSync } from "node:child_process";

// Never inherit the project's .env database or external service credentials.
const [databaseUrl, ...targets] = process.argv.slice(2);
if (!databaseUrl) throw new Error("Usage: node scripts/test-isolated.mjs <local-test-database-url> [vitest arguments]");
const url = new URL(databaseUrl);
if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !/_(test|audit)$/.test(url.pathname)) {
  throw new Error("Isolated tests require a loopback database whose name ends in _test or _audit");
}
// 与 .env.example 一致，避免 OB 默认 +08:00 将 UTC 的计划误判为迟到八小时。
if (!url.searchParams.has("timezone")) url.searchParams.set("timezone", "Z");
const env = {
  ...process.env,
  DATABASE_URL: url.toString(),
  MIGRATION_FOREIGN_KEY_MODE: "application",
  NODE_ENV: "test",
  APP_BOOTSTRAP_TOKEN: "isolated-test-bootstrap-0123456789",
  PAYLOAD_ENCRYPTION_KEY: "a".repeat(64),
  MAIL_PROVIDER: "json",
  MAIL_HTTP_URL: "",
  MAIL_HTTP_TOKEN: "",
  SMTP_HOST: "",
  SMTP_USER: "",
  SMTP_PASS: "",
  HOLIDAY_API_URL: "",
  HOLIDAY_API_APP_KEY: "",
  TASK_CALLBACK_SIGN_SECRET: "isolated-test-signing-0123456789",
  SSRF_ALLOW_PRIVATE: "true",
  SSRF_ALLOW_LOCALHOST: "true",
  LOG_LEVEL: "error",
};
for (const args of [
  ["scripts/migrate-deploy.mjs"],
  ["node_modules/vitest/vitest.mjs", "run", ...(targets.length ? targets : ["tests"]), "--no-file-parallelism"],
]) {
  const result = spawnSync(process.execPath, args, { env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
