// The part of an invented shop that runs in the browser. The tests build it with esbuild and open it in Chromium.
import * as Sentry from "@sentry/browser";

const dsn = document.querySelector<HTMLMetaElement>('meta[name="dsn"]')!.content;
Sentry.init({ dsn, release: "shop-web@2.0.0", environment: "test", tracesSampleRate: 1, integrations: [Sentry.browserTracingIntegration()] });
Sentry.setUser({ username: "ann" });

interface Item {
  name: string;
  offer?: { percent: number };
}

class Basket {
  readonly #items: Item[];

  constructor(items: Item[]) {
    this.#items = items;
  }

  cheapestOffer(): number {
    return Math.min(...this.#items.map((item) => item.offer!.percent));
  }
}

function showOffer(): void {
  const basket = new Basket([{ name: "tea", offer: { percent: 10 } }, { name: "cup" }]);
  document.body.append(String(basket.cheapestOffer()));
}

document.querySelector("#offer")!.addEventListener("click", showOffer);
document.querySelector("#later")!.addEventListener("click", async () => {
  await fetch("/missing");
  throw new Error("nobody waits for this");
});
