-- Rubric-reviewed task criteria, reviewer scores (0-5), and aggregated mean reviews.
CREATE TABLE IF NOT EXISTS rubric_criteria (
  id TEXT PRIMARY KEY,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rubric_criteria_task
  ON rubric_criteria (task_id, position);

CREATE TABLE IF NOT EXISTS rubric_reviews (
  id UUID PRIMARY KEY,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  reviewer_address TEXT NOT NULL,
  mean_score NUMERIC(4, 2) NOT NULL CHECK (mean_score >= 0 AND mean_score <= 5),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (task_id, reviewer_address)
);

CREATE TABLE IF NOT EXISTS rubric_scores (
  id UUID PRIMARY KEY,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  reviewer_address TEXT NOT NULL,
  criterion_id TEXT NOT NULL REFERENCES rubric_criteria(id) ON DELETE CASCADE,
  score INTEGER NOT NULL CHECK (score >= 0 AND score <= 5),
  comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (task_id, reviewer_address, criterion_id)
);

CREATE INDEX IF NOT EXISTS idx_rubric_scores_task
  ON rubric_scores (task_id, reviewer_address);
