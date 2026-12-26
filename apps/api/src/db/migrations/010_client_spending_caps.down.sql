-- Reverts 010_client_spending_caps.sql.
drop index if exists chain_ops_funding_usage_idx;
drop table if exists spending_caps;
