// A program as its authors would write it: the official SDK, and Express. Started by the tests with SENTRY_DSN.
import * as Sentry from "@sentry/node";

Sentry.init({ dsn: process.env.SENTRY_DSN, release: "shop@1.2.0", environment: "test", tracesSampleRate: 1 });
const { default: express } = await import("express");

class PaymentError extends Error {
  name = "PaymentError";
}

function charge(amount) {
  throw new Error(`provider refused ${amount}`);
}

function pay(request, response) {
  Sentry.setUser({ id: "7", email: "ann@example.com" });
  Sentry.setTag("plan", "pro");
  Sentry.addBreadcrumb({ category: "basket", message: "added green tea", data: { sku: "tea-1", password: "hunter2horse" } });
  try {
    charge(Number(request.query.amount));
  } catch (cause) {
    throw new PaymentError("payment failed", { cause });
  }
  response.end();
}

const app = express();
app.get("/pay", pay);
Sentry.setupExpressErrorHandler(app);
app.use((_error, _request, response, _next) => response.status(500).end());

const server = app.listen(0, "127.0.0.1", async () => {
  const url = `http://127.0.0.1:${server.address().port}`;
  await fetch(`${url}/pay?amount=5&token=hunter2horse`, { headers: { Authorization: "Bearer hunter2horse", Cookie: "session=hunter2horse" } });
  Sentry.captureMessage("stock is low", "warning");
  await Promise.any([Promise.reject(new Error("feed one")), Promise.reject(new Error("feed two"))]).catch((error) => Sentry.captureException(error));
  const sent = await Sentry.flush(5000);
  server.close();
  process.exit(sent ? 0 : 1);
});
