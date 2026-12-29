/** Calls `onStop` once when the stream ends: whoever started the process closed its end. */
export function stopWhenStdinCloses(stdin: NodeJS.ReadableStream, onStop: () => void): void {
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    onStop();
  };
  stdin.once("end", stop);
  stdin.once("error", stop);
  stdin.resume();
}
