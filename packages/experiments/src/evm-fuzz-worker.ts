import { executeFuzzChunk, type FuzzChunkRequest } from "./evm-fuzz-core.js";

process.on("message", async (req: FuzzChunkRequest) => {
  try {
    const result = await executeFuzzChunk(req);
    process.send?.({ ok: true, result });
  } catch (err: any) {
    process.send?.({ ok: false, error: err?.message ?? String(err) });
  }
});
