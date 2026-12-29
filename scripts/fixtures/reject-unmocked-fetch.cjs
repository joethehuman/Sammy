globalThis.fetch = async function rejectUnmockedFetch() {
  process.exitCode = 1;
  throw new Error("Offline verification attempted a request without a fixture.");
};
