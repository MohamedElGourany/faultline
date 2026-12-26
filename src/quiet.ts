/**
 * Node.js calls its SQLite module experimental, and says so at every start. The version is pinned by what the tests run
 * on, so that is not news to whoever runs this program. All other warnings are shown as usual.
 *
 * This has to be the first import of a program, because the warning comes with the first import of the module.
 */
const printers = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  if (warning.name === "ExperimentalWarning" && warning.message.startsWith("SQLite")) return;
  for (const listener of printers) listener(warning);
});

export {};
