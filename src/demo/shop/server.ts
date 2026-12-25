// Runs the shop with the official SDK, and sends a few invented customers through it.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import * as Sentry from "@sentry/node";
import { placeOrder, type Order } from "./orders.ts";

const { SHOP_DSN, SHOP_PORT, SHOP_RELEASE, SHOP_PAGE_DSN } = process.env as Record<string, string>;
Sentry.init({ dsn: SHOP_DSN!, release: SHOP_RELEASE!, environment: "production" });

const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="dsn" content="${SHOP_PAGE_DSN}">
<meta name="release" content="${SHOP_RELEASE}">
<title>A broken tea shop</title>
<style>
  body { font: 17px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1rem; color: #1b2a2e; }
  button { font: inherit; padding: .5rem .9rem; margin: 0 .5rem .5rem 0; border: 1px solid #1b2a2e; background: #fff; border-radius: 3px; cursor: pointer; }
  button:hover { background: #eef3f2; }
  output { display: block; min-height: 1.5rem; margin-top: 1rem; }
</style>
<h1>A broken tea shop</h1>
<p>Each button runs into a real mistake in the code of this page or of its server. The errors go to Faultline through the official SDK, and show up there a moment later.</p>
<button id="offer">Show the basket</button>
<button id="menu">Open the menu</button>
<button id="order">Order green tea</button>
<button id="gift">Pay with a gift card</button>
<output></output>
<script src="/assets/shop.js"></script>
</html>`;
const script = readFileSync(new URL("./assets/shop.js", import.meta.url));

let nextOrder = 20_480;
const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://shop");
  if (request.method === "GET" && url.pathname === "/assets/shop.js") {
    response.setHeader("Content-Type", "text/javascript").end(script);
    return;
  }
  if (url.pathname !== "/api/order") {
    response.writeHead(url.pathname === "/" ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" }).end(url.pathname === "/" ? page : "");
    return;
  }
  const field = (name: string, otherwise: string): string => url.searchParams.get(name) ?? otherwise;
  const order: Order = { id: nextOrder++, sku: field("sku", "green"), count: Number(field("count", "1")), postcode: field("postcode", "8050") };
  const giftCard = url.searchParams.get("gift");
  if (giftCard) order.giftCard = giftCard;
  void Sentry.withScope(async (scope) => {
    scope.setTransactionName("POST /api/order");
    scope.setUser({ email: field("customer", "you@example.com") });
    try {
      response.end(await placeOrder(order));
    } catch (error) {
      Sentry.captureException(error);
      response.writeHead(500).end("Something went wrong.");
    }
  });
});

const CUSTOMERS = ["ann", "bo", "cleo", "dario", "elif", "finn"].map((name) => `${name}@example.com`);
const VISITS = ["sku=green&count=2", "sku=oolong&count=1", "sku=assam&count=8", "sku=green&count=1&postcode=0000", "sku=mint&count=3", "sku=assam&count=6"];

server.listen(Number(SHOP_PORT), "127.0.0.1", () => {
  let visit = 0;
  const send = (query: string): void => {
    const customer = CUSTOMERS[Math.floor(Math.random() * CUSTOMERS.length)]!;
    fetch(`http://127.0.0.1:${SHOP_PORT}/api/order?${query}&customer=${customer}`, { method: "POST" }).catch(() => undefined);
  };
  setInterval(() => send(VISITS[visit++ % VISITS.length]!), 3000);
  // Nobody has paid with this card before. This is the new error that the demo promises.
  setTimeout(() => send("sku=green&count=1&gift=TEA-25"), 25_000);
});

// Ends with the demo, also if that is stopped the hard way.
process.on("disconnect", () => process.exit());
