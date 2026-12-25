export type AgentStatus = "idle" | "working" | "blocked" | "offline";

export interface WorkspaceGitInfo {
  branch: string;
  dirty_count: number;
  modified_files: string[];
  head_commit: string;
}

export interface AgentRecord {
  id: string;
  name: string;
  model: string;
  tool: string;
  role: string;
  workspace: string;
  status: AgentStatus;
  current_summary: string;
  active_files: string[];
  git_branch: string;
  git_dirty_count: number;
  last_heartbeat: string;
  created_at: string;
}

export interface FileConflict {
  file: string;
  agents: Array<{
    id: string;
    name: string;
    model: string;
    tool: string;
    status: AgentStatus;
  }>;
}

export interface FileLockRecord {
  file: string;
  agent_id: string;
  agent_name?: string;
  reason: string;
  expires_at: string;
  created_at: string;
}

export type TaskStatus = "todo" | "in_progress" | "in_review" | "done" | "blocked";
export type TaskPriority = "low" | "medium" | "high" | "urgent";

export interface TaskRecord {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  stage: string;
  depends_on: string[];
  workspace: string;
  created_by: string;
  assignee: string | null;
  files: string[];
  result_summary: string;
  created_at: string;
  updated_at: string;
}

export interface MemoryRecord {
  id: string;
  namespace: string;
  key: string;
  title: string;
  content: string;
  tags: string[];
  workspace: string;
  author_agent_id: string;
  created_at: string;
  updated_at: string;
}

export type MessageKind = "info" | "handoff" | "review_request" | "question" | "directive";

export interface MessageRecord {
  id: string;
  from_agent_id: string;
  to_agent_id: string; // "*" for broadcast
  kind: MessageKind;
  subject: string;
  body: string;
  task_id: string | null;
  files: string[];
  read_by: string[];
  created_at: string;
}

export interface ActivityRecord {
  id: number;
  actor: string;
  event_type: string;
  summary: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export type CleanupTarget = "offline_agents" | "done_tasks" | "messages" | "activities" | "all";

export interface MindMapNode {
  lock?: "structure" | "full";
  id: string;
  label: string;
  collapsed?: boolean;
  assignee?: string;
  status?: "" | TaskStatus;
  note?: string;
  files?: string[];
  task_id?: string;
  color?: "auto" | "blue" | "mint" | "lavender" | "amber";
  children: MindMapNode[];
}

export interface ApiModelPublic {
  id: string;
  name: string;
  provider: string;
  base_url: string;
  model: string;
  role: string;
  system_prompt: string;
  api_key_masked: string;
  has_api_key: boolean;
  created_at: string;
  updated_at: string;
}

export interface ApiModelSecret extends ApiModelPublic {
  api_key: string;
}

export interface FusionSnapshot {
  agents: AgentRecord[];
  api_models: ApiModelPublic[];
  conflicts: FileConflict[];
  file_locks: FileLockRecord[];
  tasks: TaskRecord[];
  memories: MemoryRecord[];
  messages: MessageRecord[];
  activities: ActivityRecord[];
  workflow_stages: string[];
  workspaces_git?: Record<string, WorkspaceGitInfo>;
  server_time: string;
}

export interface AgentBriefing {
  server_time: string;
  you: AgentRecord | null;
  other_agents: AgentRecord[];
  file_conflicts: FileConflict[];
  file_locks: FileLockRecord[];
  unread_messages: MessageRecord[];
  active_tasks: TaskRecord[];
  recent_memories: MemoryRecord[];
  recent_activities: ActivityRecord[];
}
