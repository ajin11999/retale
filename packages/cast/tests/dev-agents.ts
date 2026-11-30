// Used only by the portable-client acceptance test against the isolated Retale dev stack.
import assert from "node:assert/strict";
import { checked, db, graphql, pool } from "../../console/scripts/retale-dev-smoke-client.ts";

export async function withDevCastAgents<T>(token: string, run: () => Promise<T>): Promise<T> {
  const tasks = ["invoice_extraction", "vendor_pricelist_extraction", "rfq_drafting"] as const;
  const previous = await db.query.agentAssignments.findMany();
  const created: string[] = [];
  const installed = new Map<string, string>();
  try {
    for (const role of ["invoice", "decision"] as const) {
      const prefix = role.toUpperCase();
      const model = process.env[`RETALE_DEV_${prefix}_MODEL`];
      const baseUrl = process.env[`RETALE_AGENT_${prefix}_BASE_URL`];
      const credentialRef = `RETALE_AGENT_${prefix}_KEY`;
      assert(model && baseUrl && process.env[credentialRef], "Load the dev model configuration.");
      const endpoint = new URL(baseUrl);
      assert(!model.startsWith("retale-fixture-") && !["fixture","localhost","127.0.0.1","[::1]"].includes(endpoint.hostname), "Expected a real configured dev model.");
      const agent = checked(await graphql<{ saveAgent: { id: string } }>(
        "mutation Add($input:AgentInput!){saveAgent(input:$input){id}}",
        { input:{name:`Cast acceptance ${role} ${crypto.randomUUID()}`, apiKind:"openai_chat_completions", baseUrl, model, credentialRef, vision: role === "invoice", text:true} }, token,
      )).saveAgent;
      created.push(agent.id);
      for (const task of tasks.filter(t => role === "decision" ? t === "rfq_drafting" : t !== "rfq_drafting")) {
        checked(await graphql("mutation Set($task:AgentTask!,$id:ID!){assignAgent(task:$task,agentId:$id){agentId}}", { task, id:agent.id }, token));
        installed.set(task, agent.id);
      }
    }
    return await run();
  } finally {
    // Compare against our temporary assignment before restoring; preserve edits made by another user.
    for (const [task, id] of installed) {
      const old = previous.find(row => row.task === task);
      if (old) await pool.execute("UPDATE agent_assignments SET agent_id=? WHERE task=? AND agent_id=?", [old.agentId,task,id]);
      else await pool.execute("DELETE FROM agent_assignments WHERE task=? AND agent_id=?", [task,id]);
    }
    for (const id of created) {
      await pool.execute("DELETE FROM agents WHERE id=? AND NOT EXISTS (SELECT 1 FROM agent_assignments WHERE agent_id=?)", [id,id]);
    }
  }
}
