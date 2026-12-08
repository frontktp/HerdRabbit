// A request that names something malformed or unknown. Kept on its own so code
// that runs without Herdr (bin/ai-accounts.mjs) can use it without loading the
// Herdr client.
export class InputValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "InputValidationError";
  }
}
