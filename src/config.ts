import { parseArgs } from "node:util";

export interface Config {
  host: string;
  port: number;
  file: string;
  /** How browsers and SDKs reach this server. Links, DSNs and the cookie depend on it. */
  publicUrl: string;
  trustProxy: boolean;
  smtpUrl?: string;
  mailFrom?: string;
  allowedHosts: ReadonlySet<string>;
}

export class UsageError extends Error {}

/** Reads the options of `faultline start`. Each can also come from the environment, and the command line wins. */
export function readConfig(args: string[], env: NodeJS.ProcessEnv): Config {
  const { values } = parseArgs({
    args,
    options: {
      host: { type: "string" },
      port: { type: "string" },
      data: { type: "string" },
      "public-url": { type: "string" },
      "trust-proxy": { type: "boolean" },
    },
  });
  const host = values.host ?? env.FAULTLINE_HOST ?? "127.0.0.1";
  const port = Number(values.port ?? env.FAULTLINE_PORT ?? 9550);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new UsageError("The port has to be a number up to 65535.");
  const publicUrl = (values["public-url"] ?? env.FAULTLINE_PUBLIC_URL ?? `http://${host === "0.0.0.0" || host === "::" ? "localhost" : host}:${port}`).replace(/\/+$/, "");
  if (!/^https?:/.test(publicUrl) || !URL.canParse(publicUrl) || new URL(publicUrl).pathname !== "/") {
    throw new UsageError("The public URL has to look like https://errors.example.com, without a path.");
  }
  return {
    host,
    port,
    file: values.data ?? env.FAULTLINE_DATA ?? "faultline.db",
    publicUrl,
    trustProxy: values["trust-proxy"] ?? env.FAULTLINE_TRUST_PROXY === "1",
    ...(env.FAULTLINE_SMTP_URL && { smtpUrl: env.FAULTLINE_SMTP_URL }),
    ...(env.FAULTLINE_MAIL_FROM && { mailFrom: env.FAULTLINE_MAIL_FROM }),
    allowedHosts: new Set((env.FAULTLINE_ALLOW_INTERNAL ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean)),
  };
}
