import { MilestoneEvent, MilestoneId } from "@t3tools/contracts/milestones";
import * as Schema from "effect/Schema";

const isMilestone = Schema.is(MilestoneEvent);
const isId = (value: string | null) =>
  value !== null && value.length <= 2048 && /^[A-Za-z0-9._:!~*'()%-]+$/.test(value);

// environmentId must come from the authenticated peer, never from its event payload.
export function normalize(
  environmentId: string,
  type: string,
  data: unknown,
): MilestoneEvent | undefined {
  if (
    !/^[A-Za-z0-9_-]{1,128}$/.test(environmentId) ||
    !data || typeof data !== "object" || "environmentId" in data ||
    !(type === "thread.run_settled" || type === "thread.needs_input" || type === "thread.input_resolved") ||
    !isMilestone(data) || data.type !== type || data.isSubagentChild ||
    !isId(data.threadId) || !isId(data.projectId) ||
    (data.parentThreadId !== null && !isId(data.parentThreadId)) ||
    (data.workflowRunId !== undefined && !isId(data.workflowRunId))
  ) return;

  // OrchestrationMilestones produces DateTime.formatIso and type:<run or request id>.
  const at = Date.parse(data.occurredAt);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== data.occurredAt) return;
  const target = data.type === "thread.run_settled" ? data.runId : data.requestId;
  if (!isId(target) || data.id !== `${type}:${target}`) return;

  // Rebuild rather than forwarding arbitrary input, including provider labels, prompts and answers.
  const base = {
    environmentId,
    id: MilestoneId.make(`peer:${environmentId}:${data.id}`),
    occurredAt: data.occurredAt,
    projectId: data.projectId,
    threadId: data.threadId,
    parentThreadId: data.parentThreadId,
    isSubagentChild: false,
    ...(data.workflowRunId === undefined ? {} : { workflowRunId: data.workflowRunId }),
  };
  switch (data.type) {
    case "thread.run_settled":
      return { ...base, actor: { type: "agent" }, type: data.type, runId: data.runId, outcome: data.outcome };
    case "thread.needs_input":
      return { ...base, actor: { type: "agent" }, type: data.type, requestId: data.requestId, kind: data.kind };
    case "thread.input_resolved":
      return {
        ...base,
        actor: { type: data.resolution === "resolved" ? "user" : "system" },
        type: data.type,
        requestId: data.requestId,
        kind: data.kind,
        resolution: data.resolution,
      };
  }
}
