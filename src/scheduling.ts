/** Longest an operation computes before letting anything else on the thread run, in ms. */
export const MAX_BLOCKING_MS = 25;

/**
 * Resolves on a later turn of the event loop, so that rendering, input and other
 * requests get a chance to run. Unlike a timer, a message is not slowed down in
 * a background tab.
 */
export function nextTurn(): Promise<void> {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(null);
  });
}
