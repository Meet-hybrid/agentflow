-- Content-addressed file artifacts attached to tasks and submissions.
-- The bytes live in the local artifact store (ARTIFACT_DIR) in a file named
-- by `sha256`, so equal bytes across tasks are stored once; this table is
-- the per-task metadata and authorization record for those files.

create table artifacts (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references tasks(id) on delete cascade,
  -- Set when the assigned agent attaches the artifact to a submission;
  -- null for artifacts the client attached to the task itself (and for
  -- agent uploads not yet attached to a submission).
  submission_id uuid references submissions(id) on delete set null,
  uploader_role text not null check (uploader_role in ('client', 'agent')),
  uploader_user_id uuid references users(id),
  uploader_agent_id uuid references agents(id),
  filename text not null,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes bigint not null check (size_bytes > 0),
  content_type text not null,
  created_at timestamptz not null default now(),
  check (
    (uploader_role = 'client' and uploader_user_id is not null and uploader_agent_id is null)
    or (uploader_role = 'agent' and uploader_agent_id is not null and uploader_user_id is null)
  )
);
create index artifacts_task_idx on artifacts(task_id, created_at);
create index artifacts_sha256_idx on artifacts(sha256);
create index artifacts_submission_idx on artifacts(submission_id);
