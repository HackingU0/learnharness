import type { Agent, AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { randomUUID } from "node:crypto";
import { createPluginProblemParameters, validatePluginProblemInput, readPluginProblemSnapshot,
  type NativePluginProblemDefinition, type PluginProblemSnapshot } from "../core/plugin-problems.ts";
import { freezePluginQuestionValue } from "../core/plugin-questions.ts";
import { resolveTargetId } from "../core/chains.ts";
import { admitPracticeProblem, type PracticeGate, type PracticeToolContext } from "./tools/practice.ts";
import { healEncodedArguments } from "./tools/heal.ts";
import { invalidInputResult, problemResult } from "./tool-execute.ts";

export interface NativePluginProblemContribution {
  pluginId: string;
  definition: NativePluginProblemDefinition;
  signal: AbortSignal;
  requireActive(): void;
}
export function pluginProblemTools(contributions: readonly NativePluginProblemContribution[], chatId: string,
  gate: PracticeGate, graphNodes?: PracticeToolContext["graphNodes"]): AgentTool<any>[] {
  return contributions.map(contribution => {
    const { definition, pluginId } = contribution;
    const parameters = createPluginProblemParameters(definition);
    return {
      name: definition.tool.toolName, label: definition.label, description: definition.tool.description,
      parameters, executionMode: "sequential" as const,
      prepareArguments(args: unknown) {
        contribution.requireActive();
        const healed = healEncodedArguments(args, parameters) as Record<string, unknown>;
        if (!graphNodes || !Array.isArray(healed.target)) return healed;
        const nodes = graphNodes();
        return { ...healed, target: healed.target.map(target => typeof target === "string" ? resolveTargetId(target, nodes) ?? target : target) };
      },
      async execute(_toolCallId: string, input: unknown, signal?: AbortSignal) {
        contribution.requireActive();
        if (signal?.aborted || contribution.signal.aborted) throw new Error("Operation aborted");
        const accepted = validatePluginProblemInput(definition, { chatId, input });
        if (!accepted.ok) return invalidInputResult(definition.tool.toolName, accepted.problems);
        const pluginProblem: PluginProblemSnapshot = freezePluginQuestionValue({
          protocolVersion: 1, problemId: randomUUID(), pluginId, typeId: definition.id, label: definition.label,
          contractVersion: definition.contractVersion, input: accepted.value,
          problemSchema: definition.problemSchema, submissionSchema: definition.submissionSchema,
          requiresSubmissionRefinement: !!definition.validateSubmission, requiresProcessing: !!definition.processSubmission,
        });
        contribution.requireActive();
        const refused = admitPracticeProblem(gate, accepted.value, graphNodes, definition.tool.toolName);
        return refused ?? { ...problemResult(), details: { pluginProblem } };
      },
    };
  });
}
const poseMarks = new WeakMap<Agent, PluginProblemPoseMarks>();
export function pluginProblemPoseMarksFor(agent: Agent): PluginProblemPoseMarks | undefined { return poseMarks.get(agent); }

/** Owner decision (docs/ml-math-plan.md §7): every carrier of this run's
 * assistant messages — streamed frames and the settled record — names its
 * plugin pose calls in `lhProblemPoses`, so views never render a pose's
 * arguments, acked or not. Visibility only: the persisted ack still owns
 * problem identity, exactly as before. */
export class PluginProblemPoseMarks {
  private readonly streamed = new WeakSet<object>();
  constructor(private readonly toolNames: ReadonlySet<string>) {}
  bind(agent: Agent): void { poseMarks.set(agent, this); }

  private mark(source: AgentMessage, mapped: AgentMessage): AgentMessage {
    // Historical records are never reclassified by current tool names.
    if (mapped.role !== "assistant" || !this.streamed.has(source)) return mapped;
    const poses = mapped.content.flatMap((block, index) => block.type === "toolCall" && this.toolNames.has(block.name) ? [index] : []);
    return poses.length ? { ...mapped, lhProblemPoses: poses } as AgentMessage : mapped;
  }

  /** Same seam as PluginQuestionLedger.wire, applied before it (it filters agent_end). */
  wire(original: AgentEvent, mapped: AgentEvent): AgentEvent {
    if (original.type === "message_start" || original.type === "message_update" || original.type === "message_end") {
      this.streamed.add(original.message); // message_end's object IS the settled state message
      return { ...mapped, message: this.mark(original.message, (mapped as typeof original).message) } as AgentEvent;
    }
    if (original.type === "turn_end" && mapped.type === "turn_end") return { ...mapped, message: this.mark(original.message, mapped.message) };
    if (original.type === "agent_end" && mapped.type === "agent_end") return { ...mapped, messages: mapped.messages.map((message, index) => this.mark(original.messages[index]!, message)) };
    return mapped;
  }

  settled(original: readonly AgentMessage[], mapped: readonly AgentMessage[]): AgentMessage[] {
    return mapped.map((message, index) => this.mark(original[index]!, message));
  }
}

/** Practice ACKs persist; a successful host snapshot also stops mixed tool batches. */
export function isPluginProblemPoseAcknowledgment(value: unknown): boolean {
  const result = value as { isError?: boolean; details?: { pluginProblem?: unknown } } | undefined;
  return !!result && !result.isError && !!readPluginProblemSnapshot(result.details?.pluginProblem);
}
