
import {
  respondToAssignment as respondToScheduledAssignment,
} from "@/lib/scheduling/response-service";
import type { AssignmentActor } from "@/lib/scheduling/assignment-service";
import type { RespondInput } from "@/lib/scheduling/workflow-validation";
import type { AssignmentSnapshot } from "@/lib/telegram/assignment-snapshot";

export async function respondToAssignment(
  actor: AssignmentActor,
  assignmentId: string,
  input: RespondInput,
  options: { telegramSnapshot: AssignmentSnapshot },
) {
  return respondToScheduledAssignment(
    actor,
    assignmentId,
    input,
    options,
  );
}
