// The part of the invented tea shop that runs in the browser. It is delivered minified.
import * as Sentry from "@sentry/browser";

const meta = (name: string): string => document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)!.content;
Sentry.init({ dsn: meta("dsn"), release: meta("release"), environment: "production" });
Sentry.setUser({ email: "you@example.com" });

interface Item {
  name: string;
  count: number;
  price?: { amount: number };
}

class Basket {
  readonly #items: Item[] = [];

  add(item: Item): this {
    this.#items.push(item);
    return this;
  }

  total(): number {
    return this.#items.reduce((sum, item) => sum + priceOf(item), 0);
  }
}

function priceOf(item: Item): number {
  const { amount } = item.price!;
  return Math.round(amount * item.count * 100) / 100;
}

function openMenu(): void {
  const menu = document.querySelector("#menu-panel");
  menu!.classList.add("open");
}

async function order(query: string): Promise<void> {
  const answer = await fetch(`/api/order?${query}`, { method: "POST" });
  if (!answer.ok) throw new Error(`the order was answered with status ${answer.status}`);
  show(await answer.text());
}

const show = (text: string): void => void (document.querySelector("output")!.textContent = text);
const on = (id: string, act: () => unknown): void => document.querySelector(id)!.addEventListener("click", act);

on("#offer", () => {
  const basket = new Basket().add({ name: "Green tea", count: 2, price: { amount: 6.5 } }).add({ name: "Tea cup", count: 1 });
  show(`Together: ${basket.total()}`);
});
on("#menu", openMenu);
on("#order", () => order("sku=oolong"));
on("#gift", () => order("sku=green&gift=TEA-25"));
