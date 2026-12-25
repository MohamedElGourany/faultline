#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { injectFolder, uploadFolder } from "./cli/sourcemaps.ts";
import { readConfig, UsageError } from "./config.ts";
import { runDemo } from "./demo/demo.ts";
import { Accounts } from "./server/accounts.ts";
import { HttpError } from "./server/http.ts";
import { startServer, VERSION } from "./server/app.ts";
import { Db } from "./store/db.ts";
import { createProject } from "./store/projects.ts";

const HELP = `Faultline ${VERSION}: error tracking for apps that use a Sentry SDK

  faultline start                      starts the server
      --port 9550  --host 127.0.0.1  --data faultline.db
      --public-url https://errors.example.com   how browsers and SDKs reach it
      --trust-proxy                             take client addresses from X-Forwarded-For

  faultline demo                       starts with invented errors and a broken shop
      --port 9550                      the shop uses the port after it

  faultline project add <name>         creates a project and prints its DSN
  faultline user add <email>           creates an account and prints a link to set the password
      --admin  --name "Ann"
  faultline user link <email>          prints a new link, for a forgotten password
  faultline backup <file>              copies the database while the server runs
      --data faultline.db  --public-url ...     for these four commands

  faultline sourcemaps inject <folder>   gives each script an id that its errors carry
  faultline sourcemaps upload <folder>   sends scripts and source maps to the server
      --url http://127.0.0.1:9550  --release shop@1.2.0  --prefix /assets  --dist ...
      The upload token comes from the settings of the project: FAULTLINE_TOKEN or --token

Every option of "start" can also be set in the environment, for example FAULTLINE_PUBLIC_URL.
Mail needs FAULTLINE_SMTP_URL (smtp://user:password@host:587) and FAULTLINE_MAIL_FROM.
FAULTLINE_ALLOW_INTERNAL lists hosts inside of your network that webhooks may call.`;

const print = (line = ""): void => void process.stdout.write(`${line}\n`);

async function main(args: string[]): Promise<void> {
  const [command, second, ...rest] = args;
  if (command === "start") return start(args.slice(1));
  if (command === "demo") return runDemo(args.slice(1), print);
  if (command === "sourcemaps") return sourcemaps(second, rest);
  if (command === "project" || command === "user" || command === "backup") return manage(command, args.slice(1));
  if (command === "--version") return print(VERSION);
  if (command === undefined || command === "help" || command === "--help" || command === "-h") return print(HELP);
  throw new UsageError(`There is no command "${command}". Run "faultline help".`);
}

async function start(args: string[]): Promise<void> {
  const config = readConfig(args, process.env);
  const server = await startServer(config);
  print(`Faultline is running at ${config.publicUrl}`);
  if (server.accounts.empty) print(`Create the first account here: ${config.publicUrl}/setup#${server.setupToken}`);
  const stop = (): void => {
    print("Stopping.");
    server.stop().then(() => process.exit(0), (error: unknown) => fail(error));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

function manage(command: "project" | "user" | "backup", args: string[]): void {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { data: { type: "string" }, "public-url": { type: "string" }, admin: { type: "boolean" }, name: { type: "string" } },
  });
  const config = readConfig([...(values.data ? ["--data", values.data] : []), ...(values["public-url"] ? ["--public-url", values["public-url"]] : [])], process.env);
  const [action, subject] = command === "backup" ? ["", positionals[0]] : positionals;
  if (!subject) throw new UsageError(`Something is missing. Run "faultline help".`);
  const db = new Db(config.file).migrate();
  try {
    const accounts = new Accounts(db);
    if (command === "backup") {
      if (existsSync(subject)) throw new UsageError(`${subject} exists already.`);
      db.run("VACUUM INTO ?", subject);
      print(`Wrote ${subject}.`);
    } else if (command === "project" && action === "add") {
      const project = createProject(db, subject);
      const url = new URL(config.publicUrl);
      print(`${url.protocol}//${project.key}@${url.host}/${project.id}`);
    } else if (command === "user" && action === "add") {
      print(`${config.publicUrl}/welcome#${accounts.invite(subject, values.name ?? "", values.admin === true).token}`);
    } else if (command === "user" && action === "link") {
      const row = db.get<{ id: number }>("SELECT id FROM user WHERE email = ?", subject);
      if (!row) throw new UsageError(`There is no account for ${subject}.`);
      print(`${config.publicUrl}/welcome#${accounts.newLink(row.id)}`);
    } else throw new UsageError(`There is no command "${command} ${action}". Run "faultline help".`);
  } finally {
    db.close();
  }
}

async function sourcemaps(action: string | undefined, args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { url: { type: "string" }, token: { type: "string" }, release: { type: "string" }, dist: { type: "string" }, prefix: { type: "string", default: "" } },
  });
  const folder = positionals[0];
  if (!folder || (action !== "inject" && action !== "upload")) throw new UsageError(`Write "faultline sourcemaps inject <folder>" or "faultline sourcemaps upload <folder>".`);
  if (action === "inject") return injectFolder(folder, print);
  const token = values.token ?? process.env.FAULTLINE_TOKEN;
  if (!token) throw new UsageError("The upload token is missing. Set FAULTLINE_TOKEN or use --token.");
  await uploadFolder(
    {
      folder, token, prefix: values.prefix,
      url: values.url ?? process.env.FAULTLINE_PUBLIC_URL ?? "http://127.0.0.1:9550",
      ...(values.release && { release: values.release }),
      ...(values.dist && { dist: values.dist }),
    },
    print,
  );
}

function fail(error: unknown): void {
  const expected = error instanceof UsageError || error instanceof HttpError || (error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS");
  console.error(expected ? (error as Error).message : error);
  process.exit(1);
}

main(process.argv.slice(2)).catch(fail);
