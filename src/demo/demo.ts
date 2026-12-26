import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readConfig, UsageError } from "../config.ts";
import { Accounts } from "../server/accounts.ts";
import { startServer } from "../server/app.ts";
import { Db } from "../store/db.ts";
import { createProject } from "../store/projects.ts";
import { RELEASES, seedDemo } from "./seed.ts";

/** Starts a server with invented errors, and a small shop that keeps producing new ones. Leaves nothing behind. */
export async function runDemo(args: string[], print: (line?: string) => void): Promise<void> {
  const folder = new URL("../../dist/demo/", import.meta.url);
  if (!existsSync(new URL("shop.mjs", folder))) throw new UsageError("The demo is not built. Run: npm run build");
  const home = mkdtempSync(join(tmpdir(), "faultline-demo-"));
  process.once("exit", () => rmSync(home, { recursive: true, force: true }));
  const config = { ...readConfig(args, {}), file: join(home, "demo.db") };
  const shopPort = config.port + 1;

  print("Filling the database with invented errors ...");
  const db = new Db(config.file).migrate();
  const accounts = new Accounts(db);
  const person = (email: string, name: string, isAdmin = false): { user: { id: number }; token: string } => accounts.invite(email, name, isAdmin);
  const you = person("demo@example.com", "You", true);
  const password = randomBytes(9).toString("base64url");
  await accounts.acceptInvite(you.token, password);
  const users = { ines: person("ines@example.com", "Ines Moreau", true).user.id, jonas: person("jonas@example.com", "Jonas Weber", true).user.id };
  const shop = createProject(db, "Tea shop");
  const warehouse = createProject(db, "Warehouse");
  const count = seedDemo(db, { shop: shop.id, warehouse: warehouse.id }, users, folder, Date.now());
  db.close();

  const server = await startServer(config);
  const dsn = `http://${shop.key}@${new URL(config.publicUrl).host}/${shop.id}`;
  const child = spawn(process.execPath, [fileURLToPath(new URL("shop.mjs", folder))], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: { ...process.env, SHOP_DSN: dsn, SHOP_PAGE_DSN: dsn, SHOP_PORT: String(shopPort), SHOP_RELEASE: RELEASES.current },
  });
  // The SDK has much to say about how this shop is bundled. That only matters if the shop does not run.
  let said = "";
  child.stderr!.on("data", (chunk: Buffer) => (said = (said + chunk.toString()).slice(-2000)));
  child.once("exit", (code) => code && print(`The shop has stopped.\n${said}`));

  print(`${count} events of the last two weeks. All of them are invented.`);
  print();
  print(`  Faultline      ${config.publicUrl}/tea-shop`);
  print(`                 email     demo@example.com`);
  print(`                 password  ${password}`);
  print(`  A broken shop  http://127.0.0.1:${shopPort}`);
  print();
  print("Customers of the shop keep running into its bugs. In about 25 seconds one of them finds a new one.");
  print("Press Ctrl+C to stop. The data is deleted then.");

  const stop = (): void => {
    child.kill();
    server.stop().then(() => process.exit(0), () => process.exit(1));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
