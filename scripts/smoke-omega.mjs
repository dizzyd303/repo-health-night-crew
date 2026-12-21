// One live Omega library call on NVIDIA Lightning. Prints the reply or the error.
import { runAgent } from "@future-agi/omega-core";

const model = process.env.OMEGA_MODEL || "nvidia:nvidia/nemotron-3.5-lightning-30b-a3b";
const result = await runAgent(
  { name: "Scanner", instructions: "Answer in one short sentence.", model },
  "Reply with exactly: omega-ok",
);
console.log(String(result.content || "").trim());
