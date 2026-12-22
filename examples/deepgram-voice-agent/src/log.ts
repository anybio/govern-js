// One JSON line per event. Ids, decisions, reason codes and latencies only:
// never the patient's words, a draft, or what was spoken.

export type Logger = (event: string, fields: Record<string, unknown>) => void;

export const jsonLogger: Logger = (event, fields) => {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
};

export const silentLogger: Logger = () => {};
