-- Store the originating request trace id on each chain operation so worker
-- polling and confirmation logs correlate back to the API request.
alter table chain_ops
  add column if not exists trace_id text;
