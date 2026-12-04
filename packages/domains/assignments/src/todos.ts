import type { DispatchParams, Todo, TodoGraph } from '@rawdesk/contracts/work';

export const todoRef = ({ assignmentId, todoId }: Pick<Todo, 'assignmentId' | 'todoId'>) =>
  ({ domain: 'assignments.todo', id: JSON.stringify([assignmentId, todoId]) });

export const graphRef = (assignmentId: string) => ({ domain: 'assignments.graph', id: assignmentId });
export const graphOriginRef = (assignmentId: string) => ({ domain: 'assignments.graphOrigin', id: assignmentId });

// Re-entering a status or editing the graph does not send the same dispatch
// again. The caller can schedule a new dispatch with a new message ID.
export const todoDispatchRef = (assignmentId: string, messageId: string) =>
  ({ domain: 'assignments.todoDispatch', id: JSON.stringify([assignmentId, messageId]) });

export function updateTodo<T extends Todo | TodoGraph<'wire'>>(ref: { domain: string; id: string }, value: T, expectedVersion: number) {
  return { result: value, changes: { rows: [{ ref, expectedVersion, next: { version: expectedVersion + 1, value } }] } };
}

export function followUpDispatches(todo: Todo, previous: Todo | undefined, graph: TodoGraph<'wire'> | undefined) {
  const dispatches: DispatchParams<'wire'>[] = [];
  if (todo.status === previous?.status) return dispatches;
  for (const edge of graph?.edges ?? []) {
    if (edge.prerequisiteId === todo.todoId && edge.onStatus === todo.status && edge.dispatch) dispatches.push(edge.dispatch);
  }
  return dispatches;
}
