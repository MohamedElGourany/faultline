import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";
import type { FromWorker, Operations, ToWorker } from "./worker.ts";

/** An operation that failed inside of the other thread. */
export class OperationError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

interface Waiting {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** Starts the processing thread, starts it again if it dies, and passes questions to it. */
export class Background extends EventEmitter<{ filed: [projects: number[]]; trouble: [message: string] }> {
  readonly #file: string;
  readonly #waiting = new Map<number, Waiting>();
  #worker: Worker | undefined;
  #next = 1;
  #failures = 0;
  #stopping = false;
  /** Events in the inbox, as of the last batch and the arrivals since. */
  backlog = 0;

  constructor(file: string) {
    super();
    this.#file = file;
  }

  start(careful = false): void {
    // Next to this file, in the source or in what was built from it.
    const url = new URL(import.meta.url.endsWith(".ts") ? "worker.ts" : "worker.js", import.meta.url);
    const worker = new Worker(url, {
      workerData: { file: this.#file, careful },
      // Running out of memory then ends the thread, and not the server.
      resourceLimits: { maxOldGenerationSizeMb: 1024 },
    });
    this.#worker = worker;
    let reason = "";
    worker.on("message", (message: FromWorker) => {
      if (message.type === "filed") {
        this.#failures = 0;
        this.backlog = message.waiting;
        this.emit("filed", message.projects);
        return;
      }
      const waiting = this.#waiting.get(message.id);
      this.#waiting.delete(message.id);
      if (message.error) waiting?.reject(new OperationError(message.error.name, message.error.message));
      else waiting?.resolve(message.value);
    });
    worker.on("error", (error) => (reason = error instanceof Error ? error.message : String(error)));
    worker.on("exit", () => {
      this.#worker = undefined;
      for (const { reject } of this.#waiting.values()) reject(new Error("the processing thread stopped"));
      this.#waiting.clear();
      if (this.#stopping) return;
      const pause = Math.min(1000 * 2 ** this.#failures++, 60_000);
      this.emit("trouble", `the processing thread stopped (${reason || "no reason given"}), starting it again in ${pause / 1000} s`);
      setTimeout(() => !this.#stopping && this.start(true), pause).unref();
    });
  }

  /** Tells the thread that there are new events. */
  wake(events: number): void {
    this.backlog += events;
    this.#send({ type: "work" });
  }

  call<Name extends keyof Operations>(name: Name, ...values: Parameters<Operations[Name]>): Promise<ReturnType<Operations[Name]>> {
    return new Promise((resolve, reject) => {
      if (!this.#worker) {
        reject(new Error("the processing thread is not running"));
        return;
      }
      const id = this.#next++;
      this.#waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.#send({ type: "call", id, name, values });
    });
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    const worker = this.#worker;
    if (!worker) return;
    // The thread ends after what it is doing. If that takes too long, the transaction in progress is undone.
    const ended = new Promise((resolve) => worker.once("exit", resolve));
    this.#send({ type: "stop" });
    const timer = setTimeout(() => void worker.terminate(), 10_000);
    await ended;
    clearTimeout(timer);
  }

  #send(message: ToWorker): void {
    this.#worker?.postMessage(message);
  }
}
