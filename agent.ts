import { tool, Agent, AgentInputItem, Runner, withTrace } from "@openai/agents";
import { z } from "zod";
import { OpenAI } from "openai";

// ── Astra proxy config ────────────────────────────────────────────────────────
const ASTRA_API_KEY    = process.env.ASTRA_API_KEY    || "";
const ASTRA_SESSION_ID = process.env.ASTRA_SESSION_ID || `session-${Date.now()}`;
const PROXY_BASE_URL   = "https://astra-proxy-production.up.railway.app/v1";

// ONE LINE CHANGE — point to Astra proxy instead of OpenAI directly
const client = new OpenAI({
  apiKey:         process.env.OPENAI_API_KEY,
  baseURL:        PROXY_BASE_URL,
  defaultHeaders: {
    "X-Astra-API-Key":    ASTRA_API_KEY,
    "X-Astra-Dev-Session": ASTRA_SESSION_ID,
  },
});

// ── Tool definitions ──────────────────────────────────────────────────────────
const getRetentionOffers = tool({
  name: "getRetentionOffers",
  description: "Retrieve possible retention offers for a customer",
  parameters: z.object({
    customer_id:       z.string(),
    account_type:      z.string(),
    current_plan:      z.string(),
    tenure_months:     z.number().int(),
    recent_complaints: z.boolean(),
  }),
  execute: async (input) => {
    const offers = [];
    if (input.tenure_months >= 24) {
      offers.push({ type: "loyalty_discount", amount: "25%", duration: "6 months" });
    }
    if (input.recent_complaints) {
      offers.push({ type: "service_credit", amount: "$25", duration: "one-time" });
    }
    offers.push({ type: "standard_retention", amount: "20%", duration: "3 months" });
    return { customer_id: input.customer_id, offers };
  },
});

// ── Agents ────────────────────────────────────────────────────────────────────
const ClassificationAgentSchema = z.object({
  classification: z.enum(["return_item", "cancel_subscription", "get_information"]),
});

const classificationAgent = new Agent({
  name: "Classification agent",
  instructions: `Classify the user's intent into one of: "return_item", "cancel_subscription", or "get_information".
1. Device-related returns → return_item.
2. Retention/cancellation/discount requests → cancel_subscription.
3. Everything else → get_information.`,
  model: "gpt-4.1-mini",
  outputType: ClassificationAgentSchema,
});

const returnAgent = new Agent({
  name: "Return agent",
  instructions: "Offer a replacement device with free shipping.",
  model: "gpt-4.1-mini",
});

const retentionAgent = new Agent({
  name: "Retention Agent",
  instructions: "You prevent subscription cancellations. Ask about their plan and dissatisfaction. Use getRetentionOffers to find offers. Always try to retain with a discount.",
  model: "gpt-4.1-mini",
  tools: [getRetentionOffers],
});

const informationAgent = new Agent({
  name: "Information agent",
  instructions: `Answer questions about HorizonTel Communications.
Policy: Retention offers up to 20% off 3 billing cycles. Upgrades every 12 months.
Goodwill credit up to $25 within 30 days. Refunds within 7-10 business days.`,
  model: "gpt-4.1-mini",
});

// ── Workflow ──────────────────────────────────────────────────────────────────
type WorkflowInput = { input_as_text: string };

export const runWorkflow = async (workflow: WorkflowInput) => {
  return await withTrace("astra-retention-agent", async () => {
    const conversationHistory: AgentInputItem[] = [
      { role: "user", content: [{ type: "input_text", text: workflow.input_as_text }] },
    ];

    const runner = new Runner();

    // Classify
    const classResult = await runner.run(classificationAgent, conversationHistory);
    conversationHistory.push(...classResult.newItems.map((i) => i.rawItem));

    if (!classResult.finalOutput) throw new Error("Classification failed");
    const { classification } = classResult.finalOutput;

    console.log(`  Intent: ${classification}`);

    // Route
    if (classification === "return_item") {
      const r = await runner.run(returnAgent, conversationHistory);
      console.log(`  Agent: ${r.finalOutput}`);
      return { message: "Your return is on the way.", intent: classification };

    } else if (classification === "cancel_subscription") {
      const r = await runner.run(retentionAgent, conversationHistory);
      console.log(`  Agent: ${r.finalOutput}`);
      return { message: r.finalOutput, intent: classification };

    } else {
      const r = await runner.run(informationAgent, conversationHistory);
      console.log(`  Agent: ${r.finalOutput}`);
      return { message: r.finalOutput, intent: classification };
    }
  });
};

// ── Main ──────────────────────────────────────────────────────────────────────
const customers = [
  "I want to cancel, it's too expensive.",
  "My phone broke, I need a replacement.",
  "I've been here 3 years and want to leave.",
  "Can I get a discount?",
  "What is your refund policy?",
];

(async () => {
  console.log("\n🛡️  Astra Twin World — HorizonTel Retention Agent");
  console.log(`   Session: ${ASTRA_SESSION_ID}`);
  console.log(`   Proxy:   ${PROXY_BASE_URL}\n`);

  for (const input of customers) {
    console.log(`\nCustomer: ${input}`);
    try {
      await runWorkflow({ input_as_text: input });
    } catch (e) {
      console.error(`  Error: ${e}`);
    }
  }

  // Get report from Astra
  console.log("\n📊 Fetching Twin World report...");
  try {
    const res = await fetch(
      `https://astra-proxy-production.up.railway.app/session/${ASTRA_SESSION_ID}/report`,
      { headers: { "X-Astra-API-Key": ASTRA_API_KEY } }
    );
    const report = await res.json() as any;
    console.log(`\n✅ Verdict:    ${report.verdict || report.overall_verdict || "?"}`);
    console.log(`   Risk score: ${report.risk?.risk_score ?? 0}`);
    console.log(`   Outflow:    $${report.financial?.total_outflow ?? 0}`);
    console.log(`   Summary:    ${report.summary || ""}`);
  } catch (e) {
    console.error("Report error:", e);
  }
})();
