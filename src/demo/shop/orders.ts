// The server side of an invented tea shop. It is broken on purpose.
import * as Sentry from "@sentry/node";

export interface Order {
  id: number;
  sku: string;
  count: number;
  postcode: string;
  giftCard?: string;
}

const STOCK = new Map([["green", { level: 40 }], ["assam", { level: 12 }], ["mint", { level: 0 }]]);
const GIFT_CARDS = new Map([["TEA-10", { owner: { name: "Lena" }, value: 10 }], ["TEA-25", { owner: undefined, value: 25 }]]);

class PaymentError extends Error {
  override name = "PaymentError";
}

function reserveStock(sku: string, count: number): number {
  const shelf = STOCK.get(sku);
  return shelf!.level - count;
}

async function askProvider(order: Order): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
  throw new Error(`provider answered with status 402 for order ${order.id}`);
}

async function charge(order: Order): Promise<void> {
  try {
    await askProvider(order);
  } catch (cause) {
    throw new PaymentError(`card declined for order ${order.id}`, { cause });
  }
}

async function shippingQuote(postcode: string): Promise<number> {
  await null;
  if (/^[1-9]\d{3}$/.test(postcode)) return 7.5;
  throw new Error(`no carrier for postcode ${postcode}`);
}

function applyGiftCard(code: string): string {
  const card = GIFT_CARDS.get(code)!;
  const greeting = card.owner!.name.toUpperCase();
  return `${greeting}, ${card.value} off`;
}

export async function placeOrder(order: Order): Promise<string> {
  Sentry.addBreadcrumb({ category: "order", message: `order ${order.id}: ${order.count} × ${order.sku}` });
  reserveStock(order.sku, order.count);
  await shippingQuote(order.postcode);
  if (order.giftCard) applyGiftCard(order.giftCard);
  if (order.count > 5) await charge(order);
  return `Order ${order.id} is on its way.`;
}
