alter table chain_ops
  add column if not exists sponsored boolean not null default false,
  add column if not exists signed_inner_xdr text;
