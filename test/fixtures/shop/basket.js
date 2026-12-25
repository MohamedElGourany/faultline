// A small invented program, built with esbuild and webpack in the tests.
export class Basket {
  constructor(items) {
    this.items = items;
  }

  total() {
    return this.items.reduce((sum, item) => sum + priceOf(item), 0);
  }
}

function priceOf(item) {
  const discount = item.offer ? item.offer.percent / 100 : 0;
  return item.product.price * (1 - discount);
}
